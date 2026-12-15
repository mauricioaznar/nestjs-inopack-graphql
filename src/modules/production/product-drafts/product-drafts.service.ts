import {
    BadRequestException,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
    OrderProductionProductInput,
    Product,
    ProductDraft,
    ProductDraftInlineInput,
    ProductDraftUpdateInput,
    ProductDraftUsage,
    ProductUpsertInput,
} from '../../../common/dto/entities';
import {
    getCreatedAtProperty,
    getCreatedByProperty,
    getUpdatedAtProperty,
    getUpdatedByProperty,
} from '../../../common/helpers';
import { PrismaService } from '../../../common/modules/prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import {
    findSameMeasurements,
    formatMeasurements,
    getMeasurementErrors,
    haveSameMeasurements,
    Measurements,
    summarizeDraftUsage,
} from './product-draft-rules';

// Drafts exist for corte y empaque only. Extrusion output is consumed by later
// runs, and the consumed lines can only name a catalog product.
export const DRAFT_ORDER_PRODUCTION_TYPE_ID = 1;

// A production line once its draft (if it described one) has been created.
export type ResolvedProductionLine = Omit<
    OrderProductionProductInput,
    'product_id' | 'product_draft_id' | 'product_draft'
> & {
    product_id: number | null;
    product_draft_id: number | null;
};

const normalizeDescription = (description: string) =>
    description.trim().replace(/\s+/g, ' ');

@Injectable()
export class ProductDraftsService {
    constructor(
        private prisma: PrismaService,
        private productsService: ProductsService,
    ) {}

    async getProductDrafts(): Promise<ProductDraft[]> {
        return this.prisma.product_drafts.findMany({
            where: { active: 1 },
            orderBy: [{ width: 'asc' }, { length: 'asc' }, { calibre: 'asc' }],
        });
    }

    async getProductDraft({
        product_draft_id,
    }: {
        product_draft_id: number;
    }): Promise<ProductDraft | null> {
        return this.prisma.product_drafts.findFirst({
            where: { id: product_draft_id, active: 1 },
        });
    }

    async getProductsByIds(ids: number[]): Promise<Product[]> {
        if (ids.length === 0) return [];
        return this.prisma.products.findMany({ where: { id: { in: ids } } });
    }

    // Audit snapshot for the activity trail. No `active: 1`, so it still works
    // after the soft delete.
    async getProductDraftSnapshot({
        product_draft_id,
    }: {
        product_draft_id: number;
    }): Promise<unknown> {
        return this.prisma.product_drafts.findUnique({
            where: { id: product_draft_id },
            include: {
                products: {
                    select: {
                        id: true,
                        code: true,
                        external_description: true,
                    },
                },
                order_production_type: { select: { id: true, name: true } },
            },
        });
    }

    async getUsagesByDraftIds(ids: number[]): Promise<ProductDraftUsage[]> {
        if (ids.length === 0) return [];

        const lines = await this.prisma.order_production_products.findMany({
            where: {
                product_draft_id: { in: ids },
                active: 1,
                order_productions: { active: 1 },
            },
            select: {
                product_draft_id: true,
                order_production_id: true,
                kilos: true,
                order_productions: { select: { start_date: true } },
            },
        });

        const now = new Date();
        return ids.map((id) => ({
            product_draft_id: id,
            ...summarizeDraftUsage(
                lines
                    .filter((line) => line.product_draft_id === id)
                    .map((line) => ({
                        order_production_id: line.order_production_id ?? 0,
                        kilos: line.kilos,
                        start_date: line.order_productions?.start_date ?? null,
                    })),
                now,
            ),
        }));
    }

    /**
     * Turns every line of a run into one that points to a product OR a draft,
     * creating the drafts described inside the lines.
     *
     * Takes the caller's transaction client so the run and its drafts are saved
     * together: a run that fails to save leaves no stray draft behind.
     */
    async resolveProductionLines(
        tx: Prisma.TransactionClient,
        {
            lines,
            order_production_type_id,
            current_user_id,
        }: {
            lines: OrderProductionProductInput[];
            order_production_type_id: number | null;
            current_user_id?: number | null;
        },
    ): Promise<{
        lines: ResolvedProductionLine[];
        createdDrafts: ProductDraft[];
    }> {
        const resolved: ResolvedProductionLine[] = [];
        const createdDrafts: ProductDraft[] = [];

        for (const line of lines) {
            const { product_id, product_draft_id, product_draft, ...rest } =
                line;

            if (!product_draft) {
                resolved.push({
                    ...rest,
                    product_id: product_id ?? null,
                    product_draft_id: product_draft_id ?? null,
                });
                continue;
            }

            // The same new draft on two machines of one run is one draft, as
            // long as it was described identically. A different name with the
            // same measurements is still flagged by createDraft below.
            const sameInThisRun = product_draft.allow_duplicate
                ? undefined
                : createdDrafts.find(
                      (created) =>
                          haveSameMeasurements(created, product_draft) &&
                          created.description ===
                              normalizeDescription(product_draft.description) &&
                          created.product_id ===
                              (product_draft.product_id ?? null),
                  );

            let draft = sameInThisRun;
            if (!draft) {
                draft = await this.createDraft(tx, {
                    input: product_draft,
                    order_production_type_id,
                    current_user_id,
                });
                createdDrafts.push(draft);
            }

            resolved.push({
                ...rest,
                product_id: null,
                product_draft_id: draft.id,
            });
        }

        // Checked here and not with the other run validations because a new
        // draft has no id to compare until it exists.
        const seen = new Set<string>();
        for (const line of resolved) {
            const key = `${line.machine_id}:${line.product_id}:${line.product_draft_id}`;
            if (seen.has(key)) {
                throw new BadRequestException([
                    'El mismo producto o borrador está repetido en una máquina',
                ]);
            }
            seen.add(key);
        }

        return { lines: resolved, createdDrafts };
    }

    private async createDraft(
        tx: Prisma.TransactionClient,
        {
            input,
            order_production_type_id,
            current_user_id,
        }: {
            input: ProductDraftInlineInput;
            order_production_type_id: number | null;
            current_user_id?: number | null;
        },
    ): Promise<ProductDraft> {
        if (order_production_type_id !== DRAFT_ORDER_PRODUCTION_TYPE_ID) {
            throw new BadRequestException([
                'Los borradores solo se pueden usar en corte y empaque',
            ]);
        }

        await this.validateDraft(tx, {
            input,
            order_production_type_id,
            allow_duplicate: !!input.allow_duplicate,
        });

        return tx.product_drafts.create({
            data: {
                ...getCreatedAtProperty(),
                ...getUpdatedAtProperty(),
                ...getCreatedByProperty(current_user_id),
                ...getUpdatedByProperty(current_user_id),
                description: normalizeDescription(input.description),
                width: input.width,
                length: input.length,
                calibre: input.calibre,
                product_id: input.product_id ?? null,
                order_production_type_id,
            },
        });
    }

    private async validateDraft(
        tx: Prisma.TransactionClient,
        {
            input,
            order_production_type_id,
            allow_duplicate,
            exclude_id,
        }: {
            input: Measurements & {
                description: string;
                product_id: number | null;
            };
            order_production_type_id: number;
            allow_duplicate: boolean;
            exclude_id?: number;
        },
    ): Promise<void> {
        const errors = getMeasurementErrors(input);

        if (!normalizeDescription(input.description)) {
            errors.push('La descripción del borrador es requerida');
        }

        if (input.product_id) {
            const product = await tx.products.findFirst({
                where: { id: input.product_id, active: 1 },
            });
            if (!product) {
                errors.push('El producto ligado al borrador no existe');
            } else if (
                product.order_production_type_id !== order_production_type_id
            ) {
                errors.push(
                    'El producto ligado es de otro tipo de producción',
                );
            }
        }

        if (!allow_duplicate) {
            const drafts = await tx.product_drafts.findMany({
                where: {
                    active: 1,
                    discontinued: false,
                    order_production_type_id,
                },
            });
            const match = findSameMeasurements(
                drafts.filter((draft) => draft.id !== exclude_id),
                input,
            );
            if (match) {
                errors.push(
                    `Ya existe un borrador con las mismas medidas: ${
                        match.description
                    } (${formatMeasurements(match)})`,
                );
            }
        }

        if (errors.length > 0) throw new BadRequestException(errors);
    }

    async updateProductDraft(
        input: ProductDraftUpdateInput,
        { current_user_id }: { current_user_id?: number | null } = {},
    ): Promise<ProductDraft> {
        return this.prisma.$transaction(async (tx) => {
            const previous = await tx.product_drafts.findFirst({
                where: { id: input.id, active: 1 },
            });
            if (!previous) throw new NotFoundException();

            await this.validateDraft(tx, {
                input,
                order_production_type_id: previous.order_production_type_id,
                // A draft on its way out is not competing with the others.
                allow_duplicate: !!input.allow_duplicate || input.discontinued,
                exclude_id: input.id,
            });

            // Filling an empty link is the normal path: its kilos join that
            // product's stock. Moving a link that already has production would
            // silently move stock from one product to another.
            const product_id = input.product_id ?? null;
            if (
                previous.product_id !== null &&
                previous.product_id !== product_id &&
                (await this.countLines(tx, input.id)) > 0
            ) {
                throw new BadRequestException([
                    'El borrador ya tiene producción; no se puede cambiar el producto ligado',
                ]);
            }

            return tx.product_drafts.update({
                data: {
                    ...getUpdatedAtProperty(),
                    ...getUpdatedByProperty(current_user_id),
                    description: normalizeDescription(input.description),
                    width: input.width,
                    length: input.length,
                    calibre: input.calibre,
                    discontinued: input.discontinued,
                    product_id,
                },
                where: { id: input.id },
            });
        });
    }

    /**
     * Turns a draft into a catalog product and retires it.
     *
     * An unlinked draft gets linked to the new product, so what was already
     * made becomes that product's stock. A linked draft keeps its link: those
     * kilos were already counted (and possibly sold) as the other product.
     */
    async promoteProductDraft({
        product_draft_id,
        input,
        current_user_id,
    }: {
        product_draft_id: number;
        input: ProductUpsertInput;
        current_user_id?: number | null;
    }): Promise<{ product: Product; productDraft: ProductDraft }> {
        return this.prisma.$transaction(async (tx) => {
            const draft = await tx.product_drafts.findFirst({
                where: { id: product_draft_id, active: 1 },
            });
            if (!draft) throw new NotFoundException();

            if (draft.discontinued) {
                throw new BadRequestException(['El borrador ya está retirado']);
            }
            if (input.id) {
                throw new BadRequestException([
                    'Un borrador solo se puede convertir en un producto nuevo',
                ]);
            }
            if (
                input.order_production_type_id !==
                draft.order_production_type_id
            ) {
                throw new BadRequestException([
                    'El producto debe ser del mismo tipo de producción que el borrador',
                ]);
            }

            const product = await this.productsService.upsertInput(input, {
                current_user_id,
                client: tx,
            });

            const productDraft = await tx.product_drafts.update({
                data: {
                    ...getUpdatedAtProperty(),
                    ...getUpdatedByProperty(current_user_id),
                    product_id: draft.product_id ?? product.id,
                    discontinued: true,
                },
                where: { id: draft.id },
            });

            return { product, productDraft };
        });
    }

    async deleteProductDraft({
        product_draft_id,
        current_user_id,
    }: {
        product_draft_id: number;
        current_user_id?: number | null;
    }): Promise<void> {
        if ((await this.countLines(this.prisma, product_draft_id)) > 0) {
            throw new BadRequestException([
                'El borrador ya tiene producción; retíralo en lugar de eliminarlo',
            ]);
        }

        await this.prisma.product_drafts.update({
            data: {
                ...getUpdatedAtProperty(),
                ...getUpdatedByProperty(current_user_id),
                active: -1,
            },
            where: { id: product_draft_id },
        });
    }

    private async countLines(
        client: Prisma.TransactionClient,
        product_draft_id: number,
    ): Promise<number> {
        return client.order_production_products.count({
            where: {
                product_draft_id,
                active: 1,
                order_productions: { active: 1 },
            },
        });
    }
}

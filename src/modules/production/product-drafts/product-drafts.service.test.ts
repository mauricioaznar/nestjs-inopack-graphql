import { BadRequestException } from '@nestjs/common';
import { ProductUpsertInput } from '../../../common/dto/entities';
import { ProductDraftsService } from './product-drafts.service';

// Service coverage with a mocked prisma: no database. `$transaction` hands the
// same mock to the callback, so writes inside and outside it are both visible.

const existingDraft = {
    id: 7,
    active: 1,
    description: 'Bolsa 40x60 especial',
    width: 40,
    length: 60,
    calibre: 32,
    discontinued: false,
    order_production_type_id: 1,
    product_id: null as number | null,
};

function setup({
    drafts = [] as typeof existingDraft[],
    lines = 0,
}: { drafts?: typeof existingDraft[]; lines?: number } = {}) {
    let nextId = 100;
    const prisma: any = {
        product_drafts: {
            findMany: jest.fn().mockResolvedValue(drafts),
            findFirst: jest
                .fn()
                .mockImplementation(({ where }) =>
                    Promise.resolve(
                        drafts.find((draft) => draft.id === where.id) ?? null,
                    ),
                ),
            create: jest
                .fn()
                .mockImplementation(({ data }) =>
                    Promise.resolve({ id: nextId++, ...data }),
                ),
            update: jest
                .fn()
                .mockImplementation(({ data, where }) =>
                    Promise.resolve({ ...where, ...data }),
                ),
        },
        products: {
            findFirst: jest
                .fn()
                .mockResolvedValue({ id: 3, order_production_type_id: 1 }),
        },
        order_production_products: {
            count: jest.fn().mockResolvedValue(lines),
        },
    };
    prisma.$transaction = (run: any) => run(prisma);
    const productsService: any = {
        upsertInput: jest.fn().mockResolvedValue({ id: 50 }),
    };
    return {
        prisma,
        productsService,
        service: new ProductDraftsService(prisma, productsService),
    };
}

const line = (overrides = {}) => ({
    id: null,
    machine_id: 1,
    product_id: null,
    kilos: 100,
    groups: 0,
    group_weight: 0,
    hours: null,
    ...overrides,
});

const newDraft = {
    description: ' Bolsa  nueva ',
    width: 41,
    length: 60,
    calibre: 33,
    product_id: null,
};

describe('resolveProductionLines', () => {
    it('creates the draft described in a line and points the line to it', async () => {
        const { prisma, service } = setup();
        const { lines, createdDrafts } = await service.resolveProductionLines(
            prisma,
            {
                lines: [line({ product_draft: newDraft })],
                order_production_type_id: 1,
                current_user_id: 9,
            },
        );

        expect(createdDrafts).toHaveLength(1);
        expect(createdDrafts[0].description).toBe('Bolsa nueva');
        expect(lines[0]).toMatchObject({
            id: null,
            product_id: null,
            product_draft_id: createdDrafts[0].id,
        });
        expect(lines[0]).not.toHaveProperty('product_draft');
    });

    it('leaves product lines alone', async () => {
        const { prisma, service } = setup();
        const { lines, createdDrafts } = await service.resolveProductionLines(
            prisma,
            { lines: [line({ product_id: 3 })], order_production_type_id: 1 },
        );
        expect(createdDrafts).toEqual([]);
        expect(lines[0]).toMatchObject({
            product_id: 3,
            product_draft_id: null,
        });
    });

    it('uses one draft when the same one is described on two machines', async () => {
        const { prisma, service } = setup();
        const { lines, createdDrafts } = await service.resolveProductionLines(
            prisma,
            {
                lines: [
                    line({ machine_id: 1, product_draft: newDraft }),
                    line({ machine_id: 2, product_draft: newDraft }),
                ],
                order_production_type_id: 1,
            },
        );
        expect(createdDrafts).toHaveLength(1);
        expect(lines[0].product_draft_id).toBe(lines[1].product_draft_id);
    });

    it('rejects the same draft twice on one machine', async () => {
        const { prisma, service } = setup();
        await expect(
            service.resolveProductionLines(prisma, {
                lines: [
                    line({ product_draft_id: 7 }),
                    line({ product_draft_id: 7 }),
                ],
                order_production_type_id: 1,
            }),
        ).rejects.toThrow(BadRequestException);
    });

    it('flags the same measurements under a different name', async () => {
        const { prisma, service } = setup({ drafts: [existingDraft] });
        const product_draft = {
            ...newDraft,
            description: 'Nombre distinto',
            width: 40,
            calibre: 32,
        };

        await expect(
            service.resolveProductionLines(prisma, {
                lines: [line({ product_draft })],
                order_production_type_id: 1,
            }),
        ).rejects.toMatchObject({
            response: {
                message: [expect.stringContaining('Bolsa 40x60 especial')],
            },
        });
        expect(prisma.product_drafts.create).not.toHaveBeenCalled();

        // The person confirmed they want a separate one.
        const { createdDrafts } = await service.resolveProductionLines(prisma, {
            lines: [
                line({ product_draft: { ...product_draft, allow_duplicate: true } }),
            ],
            order_production_type_id: 1,
        });
        expect(createdDrafts).toHaveLength(1);
    });

    it('allows the same name with different measurements', async () => {
        const { prisma, service } = setup({ drafts: [existingDraft] });
        const { createdDrafts } = await service.resolveProductionLines(prisma, {
            lines: [
                line({
                    product_draft: {
                        ...newDraft,
                        description: existingDraft.description,
                    },
                }),
            ],
            order_production_type_id: 1,
        });
        expect(createdDrafts).toHaveLength(1);
    });

    it('only allows drafts in corte y empaque', async () => {
        const { prisma, service } = setup();
        await expect(
            service.resolveProductionLines(prisma, {
                lines: [line({ product_draft: newDraft })],
                order_production_type_id: 2,
            }),
        ).rejects.toThrow(BadRequestException);
    });
});

describe('updateProductDraft', () => {
    const input = {
        id: 7,
        description: 'Bolsa 40x60 especial',
        width: 40,
        length: 60,
        calibre: 32,
        discontinued: false,
        product_id: 3 as number | null,
    };

    it('does not flag a draft as a duplicate of itself', async () => {
        const { service } = setup({ drafts: [existingDraft] });
        await expect(service.updateProductDraft(input)).resolves.toMatchObject({
            id: 7,
        });
    });

    it('fills an empty link even when there is production', async () => {
        const { service } = setup({ drafts: [existingDraft], lines: 4 });
        await expect(service.updateProductDraft(input)).resolves.toMatchObject({
            product_id: 3,
        });
    });

    it('refuses to move or clear a link that has production', async () => {
        const linked = { ...existingDraft, product_id: 2 };
        const { service } = setup({ drafts: [linked], lines: 4 });
        await expect(service.updateProductDraft(input)).rejects.toThrow(
            BadRequestException,
        );
        await expect(
            service.updateProductDraft({ ...input, product_id: null }),
        ).rejects.toThrow(BadRequestException);
    });
});

describe('promoteProductDraft', () => {
    const input = { order_production_type_id: 1 } as ProductUpsertInput;

    it('links an unlinked draft to the new product and retires it', async () => {
        const { prisma, productsService, service } = setup({
            drafts: [existingDraft],
        });
        const { product, productDraft } = await service.promoteProductDraft({
            product_draft_id: 7,
            input,
        });
        expect(product.id).toBe(50);
        expect(productDraft).toMatchObject({
            product_id: 50,
            discontinued: true,
        });
        // Same transaction: a failed retirement must undo the product.
        expect(productsService.upsertInput.mock.calls[0][1].client).toBe(prisma);
    });

    it('keeps the link of a draft that already counted as a product', async () => {
        const { service } = setup({
            drafts: [{ ...existingDraft, product_id: 3 }],
        });
        const { productDraft } = await service.promoteProductDraft({
            product_draft_id: 7,
            input,
        });
        expect(productDraft).toMatchObject({
            product_id: 3,
            discontinued: true,
        });
    });

    it('refuses a different production type', async () => {
        const { service } = setup({ drafts: [existingDraft] });
        await expect(
            service.promoteProductDraft({
                product_draft_id: 7,
                input: { order_production_type_id: 2 } as ProductUpsertInput,
            }),
        ).rejects.toThrow(BadRequestException);
    });
});

describe('deleteProductDraft', () => {
    it('refuses when the draft has production', async () => {
        const { prisma, service } = setup({ drafts: [existingDraft], lines: 1 });
        await expect(
            service.deleteProductDraft({ product_draft_id: 7 }),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.product_drafts.update).not.toHaveBeenCalled();
    });
});

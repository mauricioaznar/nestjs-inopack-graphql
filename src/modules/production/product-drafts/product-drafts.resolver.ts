import { Injectable, NotFoundException, UseGuards } from '@nestjs/common';
import {
    Args,
    Context,
    Int,
    Mutation,
    Parent,
    Query,
    ResolveField,
    Resolver,
    Subscription,
} from '@nestjs/graphql';
import {
    ActivityEntityName,
    ActivityTypeName,
    Product,
    ProductDraft,
    ProductDraftUpdateInput,
    ProductDraftUsage,
    ProductUpsertInput,
    User,
} from '../../../common/dto/entities';
import { RoleId } from '../../../common/dto/entities/auth/role.dto';
import {
    LoaderContext,
    toOne,
} from '../../../common/helpers/graphql/batch-loader';
import {
    captureSnapshotSafely,
    INTENTIONALLY_ABSENT,
    SnapshotCapture,
} from '../../../common/modules/pub-sub/activity-audit';
import { PubSubService } from '../../../common/modules/pub-sub/pub-sub.service';
import { AuditUsersService } from '../../../common/services/entities/audit-users.service';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RolesDecorator } from '../../auth/decorators/role.decorator';
import { GqlAuthGuard } from '../../auth/guards/gql-auth.guard';
import { ProductsService } from '../products/products.service';
import { ProductDraftsService } from './product-drafts.service';

// There is no "create" mutation here on purpose: a draft is created inline with
// the production run that makes it (upsertOrderProduction).
@Resolver(() => ProductDraft)
@UseGuards(GqlAuthGuard)
@Injectable()
export class ProductDraftsResolver {
    constructor(
        private service: ProductDraftsService,
        private productsService: ProductsService,
        private pubSubService: PubSubService,
        private auditUsersService: AuditUsersService,
    ) {}

    @Query(() => [ProductDraft])
    async getProductDrafts(): Promise<ProductDraft[]> {
        return this.service.getProductDrafts();
    }

    @Mutation(() => ProductDraft)
    @RolesDecorator(RoleId.PRODUCTION)
    async updateProductDraft(
        @Args('ProductDraftUpdateInput') input: ProductDraftUpdateInput,
        @CurrentUser() currentUser: User,
    ): Promise<ProductDraft> {
        const type = ActivityTypeName.UPDATE;
        const oldCapture = await this.capture(
            input.id,
            type,
            currentUser,
            'old_snapshot',
        );
        // OUTSIDE every audit guard — a real save failure still fails.
        const productDraft = await this.service.updateProductDraft(input, {
            current_user_id: currentUser.id,
        });
        const newCapture = await this.capture(
            input.id,
            type,
            currentUser,
            'new_snapshot',
        );
        await this.pubSubService.productDraft({
            productDraft,
            type,
            userId: currentUser.id,
            oldCapture,
            newCapture,
        });
        return productDraft;
    }

    @Mutation(() => Product)
    @RolesDecorator(RoleId.PRODUCTION)
    async promoteProductDraft(
        @Args('ProductDraftId', { type: () => Int }) productDraftId: number,
        @Args('ProductUpsertInput') input: ProductUpsertInput,
        @CurrentUser() currentUser: User,
    ): Promise<Product> {
        const oldCapture = await this.capture(
            productDraftId,
            ActivityTypeName.UPDATE,
            currentUser,
            'old_snapshot',
        );
        const { product, productDraft } =
            await this.service.promoteProductDraft({
                product_draft_id: productDraftId,
                input,
                current_user_id: currentUser.id,
            });

        // Two records changed, so the trail gets one activity for each.
        const newProductCapture = await captureSnapshotSafely(
            {
                entityName: ActivityEntityName.PRODUCT,
                entityId: product.id,
                activityType: ActivityTypeName.CREATE,
                userId: currentUser.id,
            },
            'new_snapshot',
            () =>
                this.productsService.getProductSnapshot({
                    product_id: product.id,
                }),
        );
        await this.pubSubService.product({
            product,
            type: ActivityTypeName.CREATE,
            userId: currentUser.id,
            oldCapture: INTENTIONALLY_ABSENT,
            newCapture: newProductCapture,
        });

        const newCapture = await this.capture(
            productDraftId,
            ActivityTypeName.UPDATE,
            currentUser,
            'new_snapshot',
        );
        await this.pubSubService.productDraft({
            productDraft,
            type: ActivityTypeName.UPDATE,
            userId: currentUser.id,
            oldCapture,
            newCapture,
        });
        return product;
    }

    @Mutation(() => Boolean)
    @RolesDecorator(RoleId.PRODUCTION)
    async deleteProductDraft(
        @Args('ProductDraftId', { type: () => Int }) productDraftId: number,
        @CurrentUser() currentUser: User,
    ): Promise<boolean> {
        const productDraft = await this.service.getProductDraft({
            product_draft_id: productDraftId,
        });
        if (!productDraft) throw new NotFoundException();

        const type = ActivityTypeName.DELETE;
        const oldCapture = await this.capture(
            productDraftId,
            type,
            currentUser,
            'old_snapshot',
        );
        await this.service.deleteProductDraft({
            product_draft_id: productDraftId,
            current_user_id: currentUser.id,
        });
        await this.pubSubService.productDraft({
            productDraft,
            type,
            userId: currentUser.id,
            oldCapture,
            newCapture: INTENTIONALLY_ABSENT,
        });
        return true;
    }

    private capture(
        productDraftId: number,
        activityType: ActivityTypeName,
        currentUser: User,
        side: 'old_snapshot' | 'new_snapshot',
    ): Promise<SnapshotCapture> {
        return captureSnapshotSafely(
            {
                entityName: ActivityEntityName.PRODUCT_DRAFT,
                entityId: productDraftId,
                activityType,
                userId: currentUser.id,
            },
            side,
            () =>
                this.service.getProductDraftSnapshot({
                    product_draft_id: productDraftId,
                }),
        );
    }

    // The catalog product this draft counts as, when it has one.
    @ResolveField(() => Product, { nullable: true })
    product(
        @Parent() productDraft: ProductDraft,
        @Context() ctx: LoaderContext,
    ): Promise<Product | null> {
        return toOne(
            ctx,
            'ProductDraft.product',
            productDraft.product_id,
            (ids) => this.service.getProductsByIds(ids),
            (p) => p.id,
        );
    }

    @ResolveField(() => ProductDraftUsage, { nullable: true })
    usage(
        @Parent() productDraft: ProductDraft,
        @Context() ctx: LoaderContext,
    ): Promise<ProductDraftUsage | null> {
        return toOne(
            ctx,
            'ProductDraft.usage',
            productDraft.id,
            (ids) => this.service.getUsagesByDraftIds(ids),
            (usage) => usage.product_draft_id,
        );
    }

    @ResolveField(() => User, { nullable: true })
    created_by(
        @Parent() productDraft: ProductDraft,
        @Context() ctx: LoaderContext,
    ): Promise<User | null> {
        return toOne(
            ctx,
            'audit.user',
            productDraft.created_by_id,
            (ids) => this.auditUsersService.getUsersByIds(ids),
            (u) => u.id,
        );
    }

    @Subscription(() => ProductDraft)
    async product_draft() {
        return this.pubSubService.listenForProductDraft();
    }
}

import {
    Args,
    Context,
    Mutation,
    Parent,
    Query,
    ResolveField,
    Resolver,
    Subscription,
} from '@nestjs/graphql';
import { Injectable, NotFoundException, UseGuards } from '@nestjs/common';
import {
    LoaderContext,
    toMany,
    toOne,
} from '../../../common/helpers/graphql/batch-loader';
import { OrderProductionsService } from './order-productions.service';
import {
    OrderProduction,
    OrderProductionInput,
    OrderProductionQueryArgs,
    PaginatedOrderProductions,
} from '../../../common/dto/entities/production/order-production.dto';
import { OrderProductionProduct } from '../../../common/dto/entities/production/order-production-product.dto';
import { OrderProductionEmployee } from '../../../common/dto/entities/production/order-production-employee.dto';
import {
    ActivityEntityName,
    ActivityTypeName,
    Branch,
    OrderProductionProductConsumed,
    OrderProductionType,
    User,
} from '../../../common/dto/entities';
import {
    OffsetPaginatorArgs,
    DatePaginator,
} from '../../../common/dto/pagination';
import { PubSubService } from '../../../common/modules/pub-sub/pub-sub.service';
import {
    captureSnapshotSafely,
    INTENTIONALLY_ABSENT,
} from '../../../common/modules/pub-sub/activity-audit';
import { GqlAuthGuard } from '../../auth/guards/gql-auth.guard';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RolesDecorator } from '../../auth/decorators/role.decorator';
import { RoleId } from '../../../common/dto/entities/auth/role.dto';
import { AuditUsersService } from '../../../common/services/entities/audit-users.service';
import { ProductDraftsService } from '../product-drafts/product-drafts.service';

@Resolver(() => OrderProduction)
@UseGuards(GqlAuthGuard)
@Injectable()
export class OrderProductionsResolver {
    constructor(
        private service: OrderProductionsService,
        private pubSubService: PubSubService,
        private auditUsersService: AuditUsersService,
        private productDraftsService: ProductDraftsService,
    ) {}

    @Query(() => OrderProduction)
    async getOrderProduction(
        @Args('OrderProductionId') orderProductionId: number,
    ): Promise<OrderProduction | null> {
        return this.service.getOrderProduction({
            order_production_id: orderProductionId,
        });
    }

    @Query(() => PaginatedOrderProductions)
    async paginatedOrderProductions(
        @Args({ nullable: false }) offsetPaginatorArgs: OffsetPaginatorArgs,
        @Args({ nullable: false }) datePaginator: DatePaginator,
        @Args({ nullable: false })
        orderProductionQueryArgs: OrderProductionQueryArgs,
    ): Promise<PaginatedOrderProductions> {
        return this.service.paginatedOrderProductions({
            offsetPaginatorArgs,
            datePaginator,
            orderProductionQueryArgs,
        });
    }

    @Mutation(() => OrderProduction)
    @RolesDecorator(RoleId.PRODUCTION)
    async upsertOrderProduction(
        @Args('OrderProductionInput') input: OrderProductionInput,
        @CurrentUser() currentUser: User,
    ): Promise<OrderProduction> {
        const type = !input.id
            ? ActivityTypeName.CREATE
            : ActivityTypeName.UPDATE;
        const auditContext = {
            entityName: ActivityEntityName.ORDER_PRODUCTION,
            entityId: input.id ?? null,
            activityType: type,
            userId: currentUser.id,
        };
        // Audit: capture the row BEFORE the write. On a create there is nothing
        // to capture, so the old side is intentionally absent and the pair reads
        // as "nothing -> something". Guarded: a snapshot read that throws must
        // not stop the save from happening.
        const oldCapture = input.id
            ? await captureSnapshotSafely(auditContext, 'old_snapshot', () =>
                  this.service.getOrderProductionSnapshot({
                      order_production_id: input.id!,
                  }),
              )
            : INTENTIONALLY_ABSENT;
        // OUTSIDE every audit guard — a real save failure still fails.
        const { orderProduction, createdDrafts } =
            await this.service.upsertOrderProduction(input, {
                current_user_id: currentUser.id,
            });
        const newCapture = await captureSnapshotSafely(
            { ...auditContext, entityId: orderProduction.id },
            'new_snapshot',
            () =>
                this.service.getOrderProductionSnapshot({
                    order_production_id: orderProduction.id,
                }),
        );
        await this.pubSubService.orderProduction({
            orderProduction: orderProduction,
            type,
            userId: currentUser.id,
            oldCapture,
            newCapture,
        });
        // A draft born with the run is a record of its own in the trail.
        for (const productDraft of createdDrafts) {
            const draftCapture = await captureSnapshotSafely(
                {
                    entityName: ActivityEntityName.PRODUCT_DRAFT,
                    entityId: productDraft.id,
                    activityType: ActivityTypeName.CREATE,
                    userId: currentUser.id,
                },
                'new_snapshot',
                () =>
                    this.productDraftsService.getProductDraftSnapshot({
                        product_draft_id: productDraft.id,
                    }),
            );
            await this.pubSubService.productDraft({
                productDraft,
                type: ActivityTypeName.CREATE,
                userId: currentUser.id,
                oldCapture: INTENTIONALLY_ABSENT,
                newCapture: draftCapture,
            });
        }
        return orderProduction;
    }

    @Mutation(() => Boolean)
    @RolesDecorator(RoleId.PRODUCTION)
    async deleteOrderProduction(
        @Args('OrderProductionId') orderProductionId: number,
        @CurrentUser() currentUser: User,
    ): Promise<boolean> {
        const orderProduction = await this.service.getOrderProduction({
            order_production_id: orderProductionId,
        });
        if (!orderProduction) throw new NotFoundException();
        // Must be captured before the write: the delete is soft, so afterwards
        // the production and all three child collections carry active = -1 and
        // the snapshot would come back with no children. The new side is
        // intentionally absent — "deleted" is what the dialog should show, not
        // "active went 1 -> -1".
        const oldCapture = await captureSnapshotSafely(
            {
                entityName: ActivityEntityName.ORDER_PRODUCTION,
                entityId: orderProductionId,
                activityType: ActivityTypeName.DELETE,
                userId: currentUser.id,
            },
            'old_snapshot',
            () =>
                this.service.getOrderProductionSnapshot({
                    order_production_id: orderProductionId,
                }),
        );
        await this.service.deleteOrderProduction({
            order_production_id: orderProductionId,
            current_user_id: currentUser.id,
        });
        await this.pubSubService.orderProduction({
            orderProduction,
            type: ActivityTypeName.DELETE,
            userId: currentUser.id,
            oldCapture,
            newCapture: INTENTIONALLY_ABSENT,
        });
        return true;
    }

    @ResolveField(() => [OrderProductionProduct])
    order_production_products(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<OrderProductionProduct[]> {
        return toMany(
            ctx,
            'OrderProduction.order_production_products',
            orderProduction.id,
            (ids) =>
                this.service.getOrderProductionProductsByOrderProductionIds(
                    ids,
                ),
            (opp) => opp.order_production_id,
        );
    }

    @ResolveField(() => [OrderProductionProductConsumed])
    order_production_products_consumed(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<OrderProductionProductConsumed[]> {
        return toMany(
            ctx,
            'OrderProduction.order_production_products_consumed',
            orderProduction.id,
            (ids) =>
                this.service.getOrderProductionProductsConsumedByOrderProductionIds(
                    ids,
                ),
            (oppc) => oppc.order_production_id,
        );
    }

    @ResolveField(() => [OrderProductionEmployee])
    order_production_employees(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<OrderProductionEmployee[]> {
        return toMany(
            ctx,
            'OrderProduction.order_production_employees',
            orderProduction.id,
            (ids) =>
                this.service.getOrderProductionEmployeesByOrderProductionIds(
                    ids,
                ),
            (ope) => ope.order_production_id,
        );
    }

    @ResolveField(() => Boolean)
    async is_deletable(
        @Parent() orderProduction: OrderProduction,
    ): Promise<boolean> {
        return true;
    }

    @ResolveField(() => OrderProductionType, { nullable: true })
    order_production_type(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<OrderProductionType | null> {
        return toOne(
            ctx,
            'OrderProduction.order_production_type',
            orderProduction.order_production_type_id,
            (ids) => this.service.getOrderProductionTypesByIds(ids),
            (opt) => opt.id,
        );
    }

    @ResolveField(() => Branch, { nullable: true })
    branch(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<Branch | null> {
        return toOne(
            ctx,
            'OrderProduction.branch',
            orderProduction.branch_id,
            (ids) => this.service.getBranchesByIds(ids),
            (b) => b.id,
        );
    }

    @ResolveField(() => User, { nullable: true })
    created_by(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<User | null> {
        return toOne(
            ctx,
            'audit.user',
            orderProduction.created_by_id,
            (ids) => this.auditUsersService.getUsersByIds(ids),
            (u) => u.id,
        );
    }

    @ResolveField(() => User, { nullable: true })
    updated_by(
        @Parent() orderProduction: OrderProduction,
        @Context() ctx: LoaderContext,
    ): Promise<User | null> {
        return toOne(
            ctx,
            'audit.user',
            orderProduction.updated_by_id,
            (ids) => this.auditUsersService.getUsersByIds(ids),
            (u) => u.id,
        );
    }

    @Subscription(() => OrderProduction)
    async order_production() {
        return this.pubSubService.listenForOrderProduction();
    }
}

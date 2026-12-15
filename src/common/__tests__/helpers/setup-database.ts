import { adminUser, salesUser } from '../objects/auth/users';
import { UserService } from '../../../modules/auth/users/user.service';
import { setupApp } from './setup-app';
import { orderProductionTypes } from '../objects';
import { PrismaService } from '../../modules/prisma/prisma.service';
import { branches } from '../objects/maintenance/branches';
import { orderAdjustmentTypes } from '../objects/production/order-adjustment-types';
import { orderRequestStatuses } from '../objects/sales/order-request-statuses';
import { orderSaleStatuses } from '../objects/sales/order-sale-statuses';
import { receiptTypes } from '../objects/sales/receipt-types';
import { roles } from '../objects/auth/roles';
import { productCategories } from '../objects/production/product-categories';

export default async function setupDatabase() {
    const app = await setupApp();
    const prismaService = app.get(PrismaService);

    /* DELETION */

    // level 6
    await prismaService.order_adjustment_products.deleteMany();
    await prismaService.order_production_products.deleteMany();
    await prismaService.order_production_employees.deleteMany();
    await prismaService.order_request_products.deleteMany();
    await prismaService.order_sale_products.deleteMany();
    await prismaService.transfers.deleteMany();

    // level 5
    await prismaService.order_adjustments.deleteMany();
    await prismaService.order_productions.deleteMany();
    await prismaService.order_sales.deleteMany();
    await prismaService.expenses.deleteMany();

    // level 4
    await prismaService.order_requests.deleteMany();
    // Points at products and is pointed at by the production lines above.
    await prismaService.product_drafts.deleteMany();
    await prismaService.products.deleteMany();
    await prismaService.user_roles.deleteMany();
    // Same reason as every other table in this list: the FK to `users` has no
    // `ON DELETE` clause, so MySQL defaults to RESTRICT and `users.deleteMany()`
    // below fails while a single refresh-token row survives. Without this line
    // the *second* consecutive run dies in global setup, before any test runs.
    await prismaService.refresh_tokens.deleteMany();
    // Phase 3 email-MFA codes: same RESTRICT-FK-to-users trap as
    // refresh_tokens above. Must be cleared before `users.deleteMany()` or the
    // second consecutive run dies in global setup.
    await prismaService.email_mfa_codes.deleteMany();
    // user_config: same RESTRICT-FK-to-users trap as the two above.
    await prismaService.user_config.deleteMany();
    await prismaService.account_contacts.deleteMany();

    // level 3
    await prismaService.machines.deleteMany();
    await prismaService.product_categories.deleteMany();
    await prismaService.order_adjustment_type.deleteMany();
    await prismaService.employees.deleteMany();
    await prismaService.accounts.deleteMany();

    //level 2
    await prismaService.order_production_type.deleteMany();
    await prismaService.order_request_statuses.deleteMany();
    await prismaService.order_sale_statuses.deleteMany();
    await prismaService.receipt_types.deleteMany();

    // level 1
    await prismaService.users.deleteMany();
    await prismaService.branches.deleteMany();
    await prismaService.roles.deleteMany();

    /* CREATION */
    const userService = app.get(UserService);
    await prismaService.roles.createMany({
        data: roles,
    });
    await userService.create({ ...adminUser });
    await userService.create({ ...salesUser });
    await prismaService.order_production_type.createMany({
        data: orderProductionTypes,
    });
    await prismaService.order_adjustment_type.createMany({
        data: orderAdjustmentTypes,
    });
    await prismaService.product_categories.createMany({
        data: productCategories,
    });
    await prismaService.branches.createMany({
        data: branches,
    });
    await prismaService.order_request_statuses.createMany({
        data: orderRequestStatuses,
    });
    await prismaService.order_sale_statuses.createMany({
        data: orderSaleStatuses,
    });
    await prismaService.receipt_types.createMany({
        data: receiptTypes,
    });

    await app.close();
}

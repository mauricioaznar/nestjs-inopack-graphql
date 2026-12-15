import {
    BadRequestException,
    CACHE_MANAGER,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import {
    OrderProduction,
    OrderProductionInput,
    OrderProductionQueryArgs,
    PaginatedOrderProductions,
} from '../../../common/dto/entities/production/order-production.dto';
import { OrderProductionProduct } from '../../../common/dto/entities/production/order-production-product.dto';
import {
    getCreatedAtProperty,
    getCreatedByProperty,
    getUpdatedAtProperty,
    getUpdatedByProperty,
    vennDiagram,
} from '../../../common/helpers';
import { OrderProductionEmployee } from '../../../common/dto/entities/production/order-production-employee.dto';
import { Cache } from 'cache-manager';
import {
    OffsetPaginatorArgs,
    DatePaginator,
} from '../../../common/dto/pagination';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/modules/prisma/prisma.service';
import {
    Branch,
    OrderProductionProductConsumed,
    OrderProductionType,
    ProductDraft,
} from '../../../common/dto/entities';
import dayjs from 'dayjs';
import { ProductDraftsService } from '../product-drafts/product-drafts.service';

@Injectable()
export class OrderProductionsService {
    constructor(
        private prisma: PrismaService,
        @Inject(CACHE_MANAGER) private cacheManager: Cache,
        private productDraftsService: ProductDraftsService,
    ) {}

    async getOrderProduction({
        order_production_id,
    }: {
        order_production_id: number;
    }): Promise<OrderProduction | null> {
        return this.prisma.order_productions.findFirst({
            where: {
                id: order_production_id,
                active: 1,
            },
        });
    }

    // Audit snapshot for the activity trail. Deliberately separate from
    // getOrderProduction, which is a bare row read with many callers that must
    // not pay for three child fetches.
    //
    // All THREE owned collections are included, per the 2026-07-31 decision:
    // the upsert writes products, employees and resources, so it audits all
    // three. Omitting any one would make that kind of change silently
    // invisible, which is the failure mode this feature exists to remove.
    //
    // No `active: 1` on the production itself, so a snapshot still works after
    // the soft delete. But `active: 1` on the CHILD rows is load-bearing: they
    // are soft-deleted rather than removed, so an unfiltered snapshot would ship
    // a removed row with only its `active` flag changed — and the React differ
    // ignores `active`, which would make the deletion vanish from the audit
    // entirely. See docs/features/ongoing/feature-activities-audit.md §2c-1.
    async getOrderProductionSnapshot({
        order_production_id,
    }: {
        order_production_id: number;
    }): Promise<unknown> {
        return this.prisma.order_productions.findUnique({
            where: {
                id: order_production_id,
            },
            include: {
                // Foreign keys, denormalised to id + name so the diff reads the
                // name rather than the number. See the feature doc §12. The
                // child rows need `machines` for the same reason — a line's
                // machine is a foreign key too, not just its product.
                branches: {
                    select: {
                        id: true,
                        name: true,
                    },
                },
                employees: {
                    select: {
                        id: true,
                        fullname: true,
                    },
                },
                order_production_type: {
                    select: {
                        id: true,
                        name: true,
                    },
                },
                order_production_products: {
                    where: {
                        active: 1,
                    },
                    include: {
                        products: {
                            select: {
                                id: true,
                                code: true,
                                external_description: true,
                            },
                        },
                        product_drafts: {
                            select: {
                                id: true,
                                description: true,
                            },
                        },
                        machines: {
                            select: {
                                id: true,
                                name: true,
                            },
                        },
                    },
                },
                order_production_employees: {
                    where: {
                        active: 1,
                    },
                    include: {
                        employees: {
                            select: {
                                id: true,
                                fullname: true,
                            },
                        },
                    },
                },
                order_production_products_consumed: {
                    where: {
                        active: 1,
                    },
                    include: {
                        products: {
                            select: {
                                id: true,
                                code: true,
                                external_description: true,
                            },
                        },
                        machines: {
                            select: {
                                id: true,
                                name: true,
                            },
                        },
                    },
                },
            },
        });
    }

    async getOrderProductionProducts({
        order_production_id,
    }: {
        order_production_id: number;
    }): Promise<OrderProductionProduct[]> {
        return this.prisma.order_production_products.findMany({
            where: {
                AND: [
                    {
                        order_production_id: order_production_id,
                    },
                    {
                        active: 1,
                    },
                ],
            },
        });
    }

    async getOrderProductionProductsConsumed({
        order_production_id,
    }: {
        order_production_id: number;
    }): Promise<OrderProductionProductConsumed[]> {
        return this.prisma.order_production_products_consumed.findMany({
            where: {
                AND: [
                    {
                        order_production_id: order_production_id,
                    },
                    {
                        active: 1,
                    },
                ],
            },
        });
    }

    async paginatedOrderProductions({
        offsetPaginatorArgs,
        datePaginator,
        orderProductionQueryArgs,
    }: {
        offsetPaginatorArgs: OffsetPaginatorArgs;
        datePaginator: DatePaginator;
        orderProductionQueryArgs: OrderProductionQueryArgs;
    }): Promise<PaginatedOrderProductions> {
        const startDate = datePaginator.start_date
            ? dayjs(datePaginator.start_date).utc().startOf('day').toDate()
            : undefined;
        const endDate = datePaginator.end_date
            ? dayjs(datePaginator.end_date).utc().endOf('day').toDate()
            : undefined;

        const filter =
            orderProductionQueryArgs.filter &&
            orderProductionQueryArgs.filter !== ''
                ? orderProductionQueryArgs.filter
                : undefined;

        const orderProductionsWhere: Prisma.order_productionsWhereInput = {
            AND: [
                {
                    active: 1,
                },
                startDate
                    ? {
                          start_date: {
                              gte: startDate,
                          },
                      }
                    : {},
                endDate
                    ? {
                          start_date: {
                              lte: endDate,
                          },
                      }
                    : {},
                {
                    branch_id: orderProductionQueryArgs.branch_id || undefined,
                },
                {
                    order_production_type_id:
                        orderProductionQueryArgs.order_production_type_id ||
                        undefined,
                },
                orderProductionQueryArgs.machine_id
                    ? {
                          order_production_products: {
                              some: {
                                  machine_id:
                                      orderProductionQueryArgs.machine_id,
                                  active: 1,
                              },
                          },
                      }
                    : {},
                orderProductionQueryArgs.product_id
                    ? {
                          order_production_products: {
                              some: {
                                  // Drafts that count as this product are
                                  // part of what was made of it.
                                  OR: [
                                      {
                                          product_id:
                                              orderProductionQueryArgs.product_id,
                                      },
                                      {
                                          product_drafts: {
                                              product_id:
                                                  orderProductionQueryArgs.product_id,
                                          },
                                      },
                                  ],
                                  active: 1,
                              },
                          },
                      }
                    : {},
                filter
                    ? {
                          OR: [
                              {
                                  order_production_type: {
                                      name: { contains: filter },
                                  },
                              },
                              {
                                  branches: {
                                      name: { contains: filter },
                                  },
                              },
                              {
                                  order_production_products: {
                                      some: {
                                          machines: {
                                              name: { contains: filter },
                                          },
                                          active: 1,
                                      },
                                  },
                              },
                              {
                                  order_production_products: {
                                      some: {
                                          products: {
                                              external_description: {
                                                  contains: filter,
                                              },
                                          },
                                          active: 1,
                                      },
                                  },
                              },
                              {
                                  order_production_products: {
                                      some: {
                                          products: {
                                              code: {
                                                  contains: filter,
                                              },
                                          },
                                          active: 1,
                                      },
                                  },
                              },
                              {
                                  order_production_products: {
                                      some: {
                                          product_drafts: {
                                              description: {
                                                  contains: filter,
                                              },
                                          },
                                          active: 1,
                                      },
                                  },
                              },
                              {
                                  order_production_employees: {
                                      some: {
                                          employees: {
                                              fullname: { contains: filter },
                                          },
                                          active: 1,
                                      },
                                  },
                              },
                          ],
                      }
                    : {},
            ],
        };

        const count = await this.prisma.order_productions.count({
            where: orderProductionsWhere,
        });
        const orderProductions = await this.prisma.order_productions.findMany({
            where: orderProductionsWhere,
            take: offsetPaginatorArgs.take,
            skip: offsetPaginatorArgs.skip,
            orderBy: {
                updated_at: 'desc',
            },
        });

        return {
            count: count || 0,
            docs: orderProductions || [],
        };
    }

    async getOrderProductionEmployees({
        order_production_id,
    }: {
        order_production_id: number;
    }): Promise<OrderProductionEmployee[]> {
        return this.prisma.order_production_employees.findMany({
            where: {
                AND: [
                    {
                        order_production_id: order_production_id,
                    },
                    {
                        active: 1,
                    },
                ],
            },
        });
    }

    async upsertOrderProduction(
        input: OrderProductionInput,
        { current_user_id }: { current_user_id?: number | null } = {},
    ): Promise<{
        orderProduction: OrderProduction;
        // Drafts born with this run, so the caller can log them.
        createdDrafts: ProductDraft[];
    }> {
        await this.validateOrderProduction(input);

        // Header + three line-sets (products, employees, products_consumed) must
        // land atomically: a throw partway through used to leave an orphan header
        // or a production written with only some of its rows. Validation above needs
        // no write snapshot, so it stays outside; the header upsert, each read of
        // existing rows (so every venn diff is against the same snapshot the writes
        // commit), and all nine line loops run on the transaction client `tx`.
        return this.prisma.$transaction(async (tx) => {
            const orderProduction = await tx.order_productions.upsert({
                create: {
                    ...getCreatedAtProperty(),
                    ...getUpdatedAtProperty(),
                    ...getCreatedByProperty(current_user_id),
                    ...getUpdatedByProperty(current_user_id),
                    start_date: input.start_date,
                    branch_id: input.branch_id,
                    order_production_type_id: input.order_production_type_id,
                    waste: input.waste,
                    shift: input.shift,
                },
                update: {
                    ...getUpdatedAtProperty(),
                    ...getUpdatedByProperty(current_user_id),
                    start_date: input.start_date,
                    branch_id: input.branch_id,
                    order_production_type_id: input.order_production_type_id,
                    waste: input.waste,
                    shift: input.shift,
                },
                where: {
                    id: input.id || 0,
                },
            });

            const { lines: newProductItems, createdDrafts } =
                await this.productDraftsService.resolveProductionLines(tx, {
                    lines: input.order_production_products,
                    order_production_type_id: input.order_production_type_id,
                    current_user_id,
                });
            const oldProductItems = input.id
                ? await tx.order_production_products.findMany({
                      where: {
                          order_production_id: input.id,
                      },
                  })
                : [];

            const {
                aMinusB: deleteProductItems,
                bMinusA: createProductItems,
                intersection: updateProductItems,
            } = vennDiagram({
                a: oldProductItems,
                b: newProductItems,
                indexProperties: ['id'],
            });

            // Keyed on `id`, the same property vennDiagram matched on. Keying the
            // write on product+machine while matching on `id` soft-deleted every
            // row sharing that pair, not the one the user removed.
            for await (const delItem of deleteProductItems) {
                if (delItem && delItem.id) {
                    await tx.order_production_products.updateMany({
                        data: {
                            ...getUpdatedAtProperty(),
                            active: -1,
                        },
                        where: {
                            id: delItem.id,
                        },
                    });
                }
                // await this.cacheManager.del(`product_inventory`);
            }

            for await (const createItem of createProductItems) {
                await tx.order_production_products.create({
                    data: {
                        ...getCreatedAtProperty(),
                        ...getUpdatedAtProperty(),
                        order_production_id: orderProduction.id,
                        product_id: createItem.product_id,
                        product_draft_id: createItem.product_draft_id,
                        machine_id: createItem.machine_id,
                        kilos: createItem.kilos,
                        active: 1,
                        group_weight: createItem.group_weight,
                        groups: createItem.groups,
                        hours:
                            createItem.hours !== null && createItem.hours !== 0
                                ? createItem.hours
                                : null,
                    },
                });
                // await this.cacheManager.del(`product_inventory`);
            }

            // Also keyed on `id`. The old `where` looked for the row by its *new*
            // product+machine, which no stored row carries yet — so changing either
            // of them updated nothing and the edit was silently lost.
            for await (const updateItem of updateProductItems) {
                if (updateItem && updateItem.id) {
                    await tx.order_production_products.updateMany({
                        data: {
                            ...getUpdatedAtProperty(),
                            // Both, always: switching a line from a product to
                            // a draft has to clear the one it leaves behind.
                            product_id: updateItem.product_id,
                            product_draft_id: updateItem.product_draft_id,
                            machine_id: updateItem.machine_id,
                            kilos: updateItem.kilos,
                            active: 1,
                            group_weight: updateItem.group_weight,
                            groups: updateItem.groups,
                            hours:
                                updateItem.hours !== null &&
                                updateItem.hours !== 0
                                    ? updateItem.hours
                                    : null,
                        },
                        where: {
                            id: updateItem.id,
                        },
                    });
                }
                // await this.cacheManager.del(`product_inventory`);
            }

            const newEmployeeItems = input.order_production_employees;
            const oldEmployeeItems = input.id
                ? await tx.order_production_employees.findMany({
                      where: {
                          order_production_id: input.id,
                      },
                  })
                : [];

            const {
                aMinusB: deleteEmployeeItems,
                bMinusA: createEmployeeItems,
                intersection: updateEmployeeItems,
            } = vennDiagram({
                a: oldEmployeeItems,
                b: newEmployeeItems,
                indexProperties: ['employee_id'],
            });

            for await (const delItem of deleteEmployeeItems) {
                await tx.order_production_employees.updateMany({
                    data: {
                        ...getUpdatedAtProperty(),
                        active: -1,
                    },
                    where: {
                        employee_id: delItem.employee_id,
                        order_production_id: orderProduction.id,
                    },
                });
            }

            for await (const createItem of createEmployeeItems) {
                await tx.order_production_employees.create({
                    data: {
                        ...getCreatedAtProperty(),
                        ...getUpdatedAtProperty(),
                        order_production_id: orderProduction.id,
                        employee_id: createItem.employee_id,
                        is_leader: createItem.is_leader,
                    },
                });
            }

            for await (const updateItem of updateEmployeeItems) {
                await tx.order_production_employees.updateMany({
                    data: {
                        ...getUpdatedAtProperty(),
                        employee_id: updateItem.employee_id,
                        is_leader: updateItem.is_leader,
                    },
                    where: {
                        employee_id: updateItem.employee_id,
                        order_production_id: orderProduction.id,
                    },
                });
            }

            const newResourceItems = input.order_production_products_consumed;
            const oldResourceItems = input.id
                ? await tx.order_production_products_consumed.findMany({
                      where: {
                          order_production_id: input.id,
                      },
                  })
                : [];

            const {
                aMinusB: deleteResourceItems,
                bMinusA: createResourceItems,
                intersection: updateResourceItems,
            } = vennDiagram({
                a: oldResourceItems,
                b: newResourceItems,
                indexProperties: ['id'],
            });

            // Was the widest of the three: `product_id` alone, so removing one
            // resource row soft-deleted every row for that product regardless of
            // machine.
            for await (const delItem of deleteResourceItems) {
                if (delItem && delItem.id) {
                    await tx.order_production_products_consumed.updateMany({
                        data: {
                            ...getUpdatedAtProperty(),
                            active: -1,
                        },
                        where: {
                            id: delItem.id,
                        },
                    });
                }
                // await this.cacheManager.del(`product_inventory`);
            }

            for await (const createItem of createResourceItems) {
                await tx.order_production_products_consumed.create({
                    data: {
                        ...getCreatedAtProperty(),
                        ...getUpdatedAtProperty(),
                        order_production_id: orderProduction.id,
                        product_id: createItem.product_id,
                        machine_id: createItem.machine_id,
                        kilos: createItem.kilos,
                        active: 1,
                        group_weight: createItem.group_weight,
                        groups: createItem.groups,
                        hours:
                            createItem.hours !== null && createItem.hours !== 0
                                ? createItem.hours
                                : null,
                    },
                });
                // await this.cacheManager.del(`product_inventory`);
            }

            for await (const updateItem of updateResourceItems) {
                if (updateItem && updateItem.id) {
                    await tx.order_production_products_consumed.updateMany({
                        data: {
                            ...getUpdatedAtProperty(),
                            product_id: updateItem.product_id,
                            machine_id: updateItem.machine_id,
                            kilos: updateItem.kilos,
                            active: 1,
                            group_weight: updateItem.group_weight,
                            groups: updateItem.groups,
                            hours:
                                updateItem.hours !== null &&
                                updateItem.hours !== 0
                                    ? updateItem.hours
                                    : null,
                        },
                        where: {
                            id: updateItem.id,
                        },
                    });
                }
                // await this.cacheManager.del(`product_inventory`);
            }

            return { orderProduction, createdDrafts };
        });
    }

    async validateOrderProduction(input: OrderProductionInput): Promise<void> {
        const errors: string[] = [];

        const orderProductionProducts = input.order_production_products;

        // IsOrderProductionTypeTheSameOnUpdate
        if (input.id) {
            const previousOrderProduction = await this.getOrderProduction({
                order_production_id: input.id,
            });

            if (
                previousOrderProduction?.order_production_type_id !==
                input.order_production_type_id
            ) {
                errors.push(`cant change order production type`);
            }
        }

        // IsOrderProductionTypeTheSameOnUpdate
        if (input.id) {
            const previousOrderProduction = await this.getOrderProduction({
                order_production_id: input.id,
            });

            if (previousOrderProduction?.branch_id !== input.branch_id) {
                errors.push(`cant change branch`);
            }
        }

        // DoesEveryLineHaveAProductOrADraft
        {
            orderProductionProducts.forEach(
                ({ product_id, product_draft_id, product_draft }) => {
                    const count = [
                        product_id,
                        product_draft_id,
                        product_draft,
                    ].filter(Boolean).length;
                    if (count !== 1) {
                        errors.push(
                            'Cada línea debe tener un producto o un borrador',
                        );
                    }
                },
            );
        }

        // IsProductGroupCorrectlyCalculated
        {
            orderProductionProducts.forEach((productionProduct) => {
                const { kilos, groups, group_weight, product_id } =
                    productionProduct;
                if (group_weight > 0 && kilos !== groups * group_weight) {
                    errors.push(
                        `product_id:${product_id} kilos/groups incorrectly calculated (${kilos} != ${
                            group_weight * groups
                        })`,
                    );
                }
            });
        }

        // AreProductsAndMachinesUnique — products only. Drafts are checked by
        // ProductDraftsService, once the new ones have an id.
        {
            orderProductionProducts.forEach(
                ({ machine_id: machine_id_1, product_id: product_id_1 }) => {
                    if (!product_id_1) return;
                    let count = 0;
                    orderProductionProducts.forEach(
                        ({
                            machine_id: machine_id_2,
                            product_id: product_id_2,
                        }) => {
                            if (
                                machine_id_1 === machine_id_2 &&
                                product_id_1 === product_id_2
                            ) {
                                count = count + 1;
                            }
                        },
                    );
                    if (count >= 2) {
                        errors.push(`machine_id and product_id are not unique`);
                    }
                },
            );
        }

        // DoesMachineBelongToBranch
        {
            for await (const { machine_id } of orderProductionProducts) {
                if (machine_id) {
                    const machine = await this.prisma.machines.findUnique({
                        where: {
                            id: machine_id,
                        },
                    });
                    if (machine && machine.branch_id !== input.branch_id) {
                        errors.push(
                            `Machine: ${machine_id} does not belong to branch: ${input.branch_id}`,
                        );
                    }
                }
            }
        }

        // DoMachinesBelongToOrderProductionType
        {
            for await (const { machine_id } of orderProductionProducts) {
                if (machine_id) {
                    const machine = await this.prisma.machines.findUnique({
                        where: {
                            id: machine_id,
                        },
                    });
                    if (
                        machine &&
                        machine.order_production_type_id !==
                            input.order_production_type_id
                    ) {
                        errors.push(
                            `Machine: ${machine_id} does not belong to order production type (${input.order_production_type_id})`,
                        );
                    }
                }
            }
        }

        // DoProductsBelongToOrderProductionType
        {
            for await (const { product_id } of orderProductionProducts) {
                if (product_id) {
                    const product = await this.prisma.products.findUnique({
                        where: {
                            id: product_id,
                        },
                    });
                    if (
                        product &&
                        product.order_production_type_id !==
                            input.order_production_type_id
                    ) {
                        errors.push(
                            `Product: ${product_id} does not belong to order production type: ${input.order_production_type_id}`,
                        );
                    }
                }
            }
        }

        // AreDraftsUsable
        {
            const draftIds = orderProductionProducts.flatMap(
                ({ product_draft_id }) =>
                    product_draft_id ? [product_draft_id] : [],
            );
            if (draftIds.length > 0) {
                const drafts = await this.prisma.product_drafts.findMany({
                    where: { id: { in: draftIds }, active: 1 },
                });
                // A retired draft can stay on the run that already had it, so
                // that old run remains editable, but cannot join another.
                const previousLines = input.id
                    ? await this.prisma.order_production_products.findMany({
                          where: {
                              order_production_id: input.id,
                              active: 1,
                              product_draft_id: { in: draftIds },
                          },
                      })
                    : [];

                for (const draftId of draftIds) {
                    const draft = drafts.find(({ id }) => id === draftId);
                    if (!draft) {
                        errors.push(`El borrador ${draftId} no existe`);
                        continue;
                    }
                    if (
                        draft.order_production_type_id !==
                        input.order_production_type_id
                    ) {
                        errors.push(
                            `El borrador ${draft.description} es de otro tipo de producción`,
                        );
                    }
                    if (
                        draft.discontinued &&
                        !previousLines.some(
                            ({ product_draft_id }) =>
                                product_draft_id === draftId,
                        )
                    ) {
                        errors.push(
                            `El borrador ${draft.description} está retirado`,
                        );
                    }
                }
            }
        }

        const orderProductionEmployees = input.order_production_employees;

        // AreEmployeesUnique
        {
            orderProductionEmployees.forEach(
                ({ employee_id: employee_id_1 }) => {
                    let count = 0;
                    orderProductionEmployees.forEach(
                        ({ employee_id: employee_id_2 }) => {
                            if (employee_id_1 === employee_id_2) {
                                count = count + 1;
                            }
                        },
                    );
                    if (count >= 2) {
                        errors.push(
                            `employee_id is not unique ((${employee_id_1}))`,
                        );
                    }
                },
            );
        }

        // DoEmployeesBelongToBranch
        {
            for await (const { employee_id } of orderProductionEmployees) {
                if (employee_id) {
                    const employee = await this.prisma.employees.findUnique({
                        where: {
                            id: employee_id,
                        },
                    });
                    if (employee && employee.branch_id !== input.branch_id) {
                        errors.push(
                            `employee_id does not belong to branch (employee_id: (${employee_id}), branch_id: ${input.branch_id})`,
                        );
                    }
                }
            }
        }

        // DoEmployeesBelongToOrderProductionType
        {
            for await (const { employee_id } of orderProductionEmployees) {
                if (employee_id) {
                    const employee = await this.prisma.employees.findUnique({
                        where: {
                            id: employee_id,
                        },
                    });
                    if (
                        employee &&
                        employee.order_production_type_id !==
                            input.order_production_type_id
                    ) {
                        errors.push(
                            `employee_id does not belong to order production type (employee_id: ${employee_id}, order_production_type_id: ${input.order_production_type_id})`,
                        );
                    }
                }
            }
        }

        // DoEmployeesHaveUpStatus
        {
            for await (const { employee_id } of orderProductionEmployees) {
                if (employee_id) {
                    const employee = await this.prisma.employees.findUnique({
                        where: {
                            id: employee_id,
                        },
                    });
                    if (employee && employee.is_inactive) {
                        errors.push(
                            `employee_id is inactive (dado de baja): ${employee_id}`,
                        );
                    }
                }
            }
        }

        // IsThereOnlyOneEmployeeLeader
        {
            for (const { is_leader: is_leader_1 } of orderProductionEmployees) {
                let count = 0;
                for (const {
                    is_leader: is_leader_2,
                } of orderProductionEmployees) {
                    if (is_leader_1 === 1 && is_leader_2 === 1) {
                        count = count + 1;
                    }
                }
                if (count >= 2) {
                    errors.push(`Only one leader can be selected`);
                }
            }
        }

        if (errors.length > 0) {
            throw new BadRequestException(errors);
        }
    }

    async deleteOrderProduction({
        order_production_id,
        current_user_id,
    }: {
        order_production_id: number;
        current_user_id?: number | null;
    }): Promise<boolean> {
        const orderProduction = await this.getOrderProduction({
            order_production_id,
        });

        if (!orderProduction) {
            throw new NotFoundException();
        }

        await this.prisma.order_productions.update({
            data: {
                ...getUpdatedAtProperty(),
                ...getUpdatedByProperty(current_user_id),
                active: -1,
            },
            where: {
                id: order_production_id,
            },
        });

        const orderProductionProducts = await this.getOrderProductionProducts({
            order_production_id,
        });

        for await (const orderProductionProduct of orderProductionProducts) {
            await this.prisma.order_production_products.update({
                data: {
                    ...getUpdatedAtProperty(),
                    active: -1,
                },

                where: {
                    id: orderProductionProduct.id,
                },
            });
        }

        const orderProductionEmployees = await this.getOrderProductionEmployees(
            {
                order_production_id,
            },
        );

        for await (const orderProductionEmployee of orderProductionEmployees) {
            await this.prisma.order_production_employees.update({
                data: {
                    ...getUpdatedAtProperty(),
                    active: -1,
                },

                where: {
                    id: orderProductionEmployee.id,
                },
            });
        }

        return true;
    }

    async getOrderProductionType({
        order_production_type_id,
    }: {
        order_production_type_id: number | null;
    }): Promise<OrderProductionType | null> {
        if (!order_production_type_id) {
            return null;
        }

        return this.prisma.order_production_type.findFirst({
            where: {
                id: order_production_type_id,
                active: 1,
            },
        });
    }

    async getBranch({
        branch_id,
    }: {
        branch_id: number | null;
    }): Promise<Branch | null> {
        if (!branch_id) {
            return null;
        }

        return this.prisma.branches.findFirst({
            where: {
                id: branch_id,
                active: 1,
            },
        });
    }

    // ── Batch (IN) variants for the resolve-field loaders ────────────────────
    // Each mirrors the WHERE of its singular sibling above but reads a whole page
    // of parents in one query; the loader (toOne/toMany) maps rows back per
    // parent. See feature/nestjs-resolvefield-loaders.

    async getOrderProductionProductsByOrderProductionIds(
        orderProductionIds: number[],
    ): Promise<OrderProductionProduct[]> {
        if (orderProductionIds.length === 0) return [];
        return this.prisma.order_production_products.findMany({
            where: {
                AND: [
                    { order_production_id: { in: orderProductionIds } },
                    { active: 1 },
                ],
            },
        });
    }

    async getOrderProductionProductsConsumedByOrderProductionIds(
        orderProductionIds: number[],
    ): Promise<OrderProductionProductConsumed[]> {
        if (orderProductionIds.length === 0) return [];
        return this.prisma.order_production_products_consumed.findMany({
            where: {
                AND: [
                    { order_production_id: { in: orderProductionIds } },
                    { active: 1 },
                ],
            },
        });
    }

    async getOrderProductionEmployeesByOrderProductionIds(
        orderProductionIds: number[],
    ): Promise<OrderProductionEmployee[]> {
        if (orderProductionIds.length === 0) return [];
        return this.prisma.order_production_employees.findMany({
            where: {
                AND: [
                    { order_production_id: { in: orderProductionIds } },
                    { active: 1 },
                ],
            },
        });
    }

    async getOrderProductionTypesByIds(
        ids: number[],
    ): Promise<OrderProductionType[]> {
        if (ids.length === 0) return [];
        return this.prisma.order_production_type.findMany({
            where: { id: { in: ids }, active: 1 },
        });
    }

    async getBranchesByIds(ids: number[]): Promise<Branch[]> {
        if (ids.length === 0) return [];
        return this.prisma.branches.findMany({
            where: { id: { in: ids }, active: 1 },
        });
    }
}

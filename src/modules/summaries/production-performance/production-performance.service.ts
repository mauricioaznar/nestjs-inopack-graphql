import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/modules/prisma/prisma.service';
import {
    MachineConsumptionRate,
    MachineHourlyRun,
    MachineProduct,
    MachineProductEmployeeRun,
    MachineProductRate,
    MachineProductRatePairInput,
    MachineProductPerformanceSummary,
    ProductMachinePerformanceSummary,
    ProductWithRuns,
    WeeklyAuditRun,
} from '../../../common/dto/entities';
import { convertToInt } from '../../../common/helpers/sql/convert-to-int';

// Corridas before this date predate reliable hour capture on productions: their
// kilos count but their hours read as 0, which would inflate any kg/hr ratio
// (numerator grows, denominator doesn't). It is the ONE window every production-
// performance surface reads from, and — since 2026-08-11 — the default the
// shared filter falls back to when a caller omits the date. Omitting the date
// used to mean "all of history", which is what let the grading dialog span
// pre-capture runs and read 161 kg/hr where the page read 86. Defaulting to the
// epoch makes that class of bug impossible rather than merely fixed once. Mirror
// of the frontend HOURLY_DATA_EPOCH.
export const HOURLY_DATA_EPOCH = '2026-01-01';

// How many different things a run made. Drafts have no product_id, so counting
// only that column would call a product + draft run "single product" and let its
// unreliable hours into the baselines.
const DISTINCT_PRODUCT_COUNT =
    'count(distinct product_id) + count(distinct product_draft_id)';

@Injectable()
export class ProductionPerformanceService {
    constructor(private prisma: PrismaService) {}

    // Distinct products with at least one active run line on the given machine.
    async getMachineProducts({
        machine_id,
    }: {
        machine_id: number;
    }): Promise<MachineProduct[]> {
        if (!machine_id) {
            return [];
        }
        return this.prisma.$queryRawUnsafe(`
            select distinct
                ${convertToInt('products.id', 'id')},
                products.external_description as description
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
            join products
                on products.id = opp.product_id
            where opp.active = 1
                and opp.machine_id = ${Number(machine_id)}
            order by products.external_description
        `);
    }

    // Raw run rows for any combination of machine / product: one row per
    // (line × linked employee). At least one of the two ids is required
    // (BadRequest otherwise) — an unfiltered scan of every run line would be
    // both huge and meaningless. Waste is attributed as (production.waste ÷
    // linked employees) prorated by the line's kilo share of the production
    // total — matching the employee dashboard. Productions with no linked
    // employee become a synthetic "Sin empleado asignado" row (employee_id = 0).
    // machine_id/product_id filter the product line. product_id/product_description
    // are returned so the panel can color its scatter series by product. All ids
    // are validated with Number() and dates by regex before interpolation
    // ($queryRawUnsafe).
    async getMachineProductEmployeeRuns({
        machine_id,
        product_id,
        from_date,
        to_date,
    }: {
        machine_id?: number | null;
        product_id?: number | null;
        from_date?: string | null;
        to_date?: string | null;
    }): Promise<MachineProductEmployeeRun[]> {
        if (!machine_id && !product_id) {
            throw new BadRequestException(
                'Se requiere al menos un filtro: máquina o producto.',
            );
        }
        const machineFilter = machine_id
            ? `and opp.machine_id = ${Number(machine_id)}`
            : '';
        const productFilter = product_id
            ? `and opp.product_id = ${Number(product_id)}`
            : '';
        const sharedFilters = this.buildSharedFilters({ from_date, to_date });
        return this.prisma.$queryRawUnsafe(`
            select
                ${convertToInt('coalesce(ope.employee_id, 0)', 'employee_id')},
                coalesce(e.fullname, 'Sin empleado asignado') as employee_name,
                ${convertToInt('opp.product_id', 'product_id')},
                ${convertToInt('opp.product_draft_id', 'product_draft_id')},
                coalesce(product_drafts.description, products.external_description) as product_description,
                ${convertToInt('op.id', 'order_production_id')},
                op.start_date as date,
                opp.kilos as kilos,
                opp.hours as hours,
                ${convertToInt('op.branch_id', 'branch_id')},
                ${convertToInt(
                    'op.order_production_type_id',
                    'order_production_type_id',
                )},
                ${convertToInt('pt.product_count', 'product_count')},
                case
                    when pt.total_kilos > 0
                    then (op.waste / greatest(coalesce(ec.emp_count, 1), 1))
                         * (opp.kilos / pt.total_kilos)
                    else 0
                end as waste_share
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
            left join order_production_employees ope
                on ope.order_production_id = op.id
                and ope.active = 1
            left join employees e
                on e.id = ope.employee_id
            left join products
                on products.id = opp.product_id
            left join product_drafts
                on product_drafts.id = opp.product_draft_id
            join (
                select
                    order_production_id,
                    sum(kilos) as total_kilos,
                    ${DISTINCT_PRODUCT_COUNT} as product_count
                from order_production_products
                where active = 1
                group by order_production_id
            ) pt on pt.order_production_id = op.id
            left join (
                select order_production_id, count(*) as emp_count
                from order_production_employees
                where active = 1
                group by order_production_id
            ) ec on ec.order_production_id = op.id
            where opp.active = 1
                ${machineFilter}
                ${productFilter}
                ${sharedFilters}
            order by op.start_date
        `);
    }

    // Hourly-throughput rows for any machine / product combination:
    // one row per production, no employee split. Each side is aggregated in its
    // own derived table first — joining the packed and consumed lines
    // directly would fan out (cartesian) and inflate the sums, so we pre-sum per
    // production_id then join on it. Null hours count as 0 in the denominator
    // (coalesce), per the user's decision; the client computes kg/hr as
    // totals-over-totals. The product side drives (which productions matched the
    // filters); the consumed side is left-joined and coalesced to 0 when absent.
    // At least one of the two ids is required (BadRequest otherwise).
    //
    // machine_id/product_id narrow the product side (and the consumed side by
    // machine): with a product_id set, the product side sums ONLY that product's
    // lines so kilos/hours + kg/hr reflect the single product; the consumed side
    // stays whole-production (consumption isn't attributable to one product), so
    // "Consumo kg/hr" remains the total of the matched runs — noted in the UI.
    // from_date/to_date drop productions outside the window (pre-hour-capture
    // corridas would inflate kg/hr). All ids validated with Number() and dates by
    // regex before interpolation ($queryRawUnsafe): a malformed value is ignored,
    // not injected.
    async getMachineHourlyRuns({
        machine_id,
        product_id,
        from_date,
        to_date,
    }: {
        machine_id?: number | null;
        product_id?: number | null;
        from_date?: string | null;
        to_date?: string | null;
    }): Promise<MachineHourlyRun[]> {
        if (!machine_id && !product_id) {
            throw new BadRequestException(
                'Se requiere al menos un filtro: máquina o producto.',
            );
        }
        const ppMachineFilter = machine_id
            ? `and machine_id = ${Number(machine_id)}`
            : '';
        const ppProductFilter = product_id
            ? `and product_id = ${Number(product_id)}`
            : '';
        // Consumed side is keyed by machine when a machine is selected; without
        // one it sums every consumed line of the matched production (still the
        // "full consumption of the matched runs").
        const consumedMachineFilter = machine_id
            ? `and machine_id = ${Number(machine_id)}`
            : '';
        const sharedFilters = this.buildSharedFilters({ from_date, to_date });
        return this.prisma.$queryRawUnsafe(`
            select
                ${convertToInt('op.id', 'order_production_id')},
                op.start_date as date,
                pp.kilos_produced as kilos_produced,
                pp.groups_produced as groups_produced,
                pp.hours_produced as hours_produced,
                coalesce(consumed.kilos_consumed, 0) as kilos_consumed,
                coalesce(consumed.hours_consumed, 0) as hours_consumed,
                ${convertToInt('pc.product_count', 'product_count')}
            from (
                select
                    order_production_id,
                    sum(kilos) as kilos_produced,
                    sum(coalesce(\`groups\`, 0)) as groups_produced,
                    sum(coalesce(hours, 0)) as hours_produced
                from order_production_products
                where active = 1
                    ${ppMachineFilter}
                    ${ppProductFilter}
                group by order_production_id
            ) pp
            join order_productions op
                on op.id = pp.order_production_id
                and op.active = 1
                ${sharedFilters}
            join (
                -- Distinct products in the WHOLE production (NOT narrowed by the
                -- product filter, unlike pp), so "single product" means the
                -- production made one product — the case whose packed hours are
                -- trustworthy. Matches the pt.product_count of the scatter query.
                select
                    order_production_id,
                    ${DISTINCT_PRODUCT_COUNT} as product_count
                from order_production_products
                where active = 1
                group by order_production_id
            ) pc on pc.order_production_id = op.id
            left join (
                select
                    order_production_id,
                    sum(kilos) as kilos_consumed,
                    sum(coalesce(hours, 0)) as hours_consumed
                from order_production_products_consumed
                where active = 1
                    ${consumedMachineFilter}
                group by order_production_id
            ) consumed on consumed.order_production_id = op.id
            order by op.start_date
        `);
    }

    // Batch aggregate used by production planning and by the Producción list's
    // performance flags. A null product in the request means the machine-level
    // fallback rate; a product id means the machine x product rate. It returns a
    // SINGLE window — every hourly run since HOURLY_DATA_EPOCH (the from_date the
    // callers pass, and the shared filter's default). The rolling 12-month
    // "recent" window it used to also return was dropped 2026-08-11: both windows
    // covered identical runs while hourly data starts at the epoch, so carrying
    // two only invited them to diverge in 2027. Kilos/bultos/hours/waste are
    // returned as raw sums rather than ratios so a caller can subtract a single
    // run's own contribution before dividing — the flags grade a run against a
    // baseline that excludes it.
    async getMachineProductRates({
        pairs,
        from_date,
        single_product_only,
    }: {
        pairs: MachineProductRatePairInput[];
        from_date?: string | null;
        // When true, only productions that made EXACTLY ONE product count toward
        // the packed rates. Multi-product productions capture hours on their
        // first packed row only, so their per-product kg/hr is unrecoverable;
        // this restricts the baseline to clean single-product runs. Off by
        // default, so the planning board and the Producción list flags — which
        // share this query — are unaffected.
        single_product_only?: boolean | null;
    }): Promise<MachineProductRate[]> {
        const normalizedPairs = pairs
            .map((pair) => ({
                machine_id: Number(pair.machineId),
                product_id:
                    pair.productId === null || pair.productId === undefined
                        ? null
                        : Number(pair.productId),
            }))
            .filter(
                (pair) =>
                    Number.isInteger(pair.machine_id) &&
                    pair.machine_id > 0 &&
                    (pair.product_id === null ||
                        (Number.isInteger(pair.product_id) &&
                            pair.product_id > 0)),
            );

        const uniquePairs = Array.from(
            new Map(
                normalizedPairs.map((pair) => [
                    `${pair.machine_id}:${pair.product_id ?? ''}`,
                    pair,
                ] as const),
            ).values(),
        );
        if (uniquePairs.length === 0) return [];

        const machineIds = Array.from(
            new Set(uniquePairs.map((pair) => pair.machine_id)),
        );
        const pairConditions = uniquePairs
            .filter((pair) => pair.product_id !== null)
            .map(
                (pair) =>
                    `(opp.machine_id = ${pair.machine_id} and opp.product_id = ${pair.product_id})`,
            );

        const sharedFilters = this.buildSharedFilters({ from_date });
        // pt already computes a per-production product count, so restricting to
        // single-product runs is a WHERE on it — no extra scan.
        const singleProductFilter = single_product_only
            ? 'AND pt.product_count = 1'
            : '';

        // The production's waste is a single figure for the whole run, so a
        // line only ever owns its kilo share of it. Same proration as
        // getMachineProductPerformanceSummary (no employee-count divisor).
        const wasteShare = `CASE WHEN pt.total_kilos > 0 THEN op.waste * (opp.kilos / pt.total_kilos) ELSE 0 END`;

        // Two-level aggregate. `all_*` is the single window every performance
        // surface reads: every run since HOURLY_DATA_EPOCH (the name kept from
        // when a `recent_*` window stood beside it, so no consumer renamed a
        // column).
        //
        // The INNER query collapses each production to ONE per-run row (its
        // kilos/hours/groups/waste on the machine, or the machine×product for
        // pair rates). The OUTER query then produces both baselines from that
        // grain: the `all_*` totals-over-totals sums gradeLine's ratio uses, AND
        // the mean + SAMPLE stddev of the per-run RATES the weekly audit's
        // z-layer uses (a distribution the old flat SUM could not expose). The
        // `all_*` numbers are byte-for-byte what they were before —
        // SUM(run_x) = SUM(x) and COUNT(*) over per-run rows = COUNT(DISTINCT
        // op.id) — so the planning board, list flags and Rendimiento tab are
        // untouched. The `%…%` markers are spliced per level below.
        const rateAggregate = `
            SELECT
                %PRODUCT_ID_OUT%
                ${convertToInt('runs.machine_id', 'machine_id')},
                SUM(runs.run_kilos) as all_kilos,
                SUM(runs.run_hours) as all_hours,
                SUM(runs.run_groups) as all_groups,
                ${convertToInt('COUNT(*)', 'all_runs')},
                SUM(runs.run_waste) as all_waste,
                AVG(CASE WHEN runs.run_hours > 0 AND runs.run_groups > 0
                         THEN runs.run_groups / runs.run_hours END)
                    as all_groups_rate_mean,
                STDDEV_SAMP(CASE WHEN runs.run_hours > 0 AND runs.run_groups > 0
                         THEN runs.run_groups / runs.run_hours END)
                    as all_groups_rate_std,
                ${convertToInt(
                    'SUM(CASE WHEN runs.run_hours > 0 AND runs.run_groups > 0 THEN 1 ELSE 0 END)',
                    'all_groups_rate_n',
                )},
                AVG(CASE WHEN runs.run_hours > 0
                         THEN runs.run_kilos / runs.run_hours END)
                    as all_kilos_rate_mean,
                STDDEV_SAMP(CASE WHEN runs.run_hours > 0
                         THEN runs.run_kilos / runs.run_hours END)
                    as all_kilos_rate_std,
                ${convertToInt(
                    'SUM(CASE WHEN runs.run_hours > 0 THEN 1 ELSE 0 END)',
                    'all_kilos_rate_n',
                )}
            FROM (
                SELECT
                    opp.machine_id as machine_id,
                    %PRODUCT_ID_IN%
                    SUM(COALESCE(opp.kilos, 0)) as run_kilos,
                    SUM(COALESCE(opp.hours, 0)) as run_hours,
                    SUM(COALESCE(opp.groups, 0)) as run_groups,
                    SUM(${wasteShare}) as run_waste
                FROM order_production_products opp
                JOIN order_productions op
                    ON op.id = opp.order_production_id
                    AND op.active = 1
                JOIN (
                    SELECT
                        order_production_id,
                        SUM(kilos) as total_kilos,
                        ${DISTINCT_PRODUCT_COUNT} as product_count
                    FROM order_production_products
                    WHERE active = 1
                    GROUP BY order_production_id
                ) pt ON pt.order_production_id = op.id
                WHERE opp.active = 1
                    AND opp.machine_id IN (${machineIds.join(', ')})
                    ${sharedFilters}
                    ${singleProductFilter}
                    %PAIR_FILTER%
                GROUP BY %GROUP_IN%
            ) runs
            GROUP BY %GROUP_OUT%
        `;

        const machineRates = rateAggregate
            .replace('%PRODUCT_ID_OUT%', 'NULL as product_id,')
            .replace('%PRODUCT_ID_IN%', '')
            .replace('%PAIR_FILTER%', '')
            .replace('%GROUP_IN%', 'opp.machine_id, op.id')
            .replace('%GROUP_OUT%', 'runs.machine_id');

        const pairRates = pairConditions.length
            ? rateAggregate
                  .replace(
                      '%PRODUCT_ID_OUT%',
                      `${convertToInt('runs.product_id', 'product_id')},`,
                  )
                  .replace('%PRODUCT_ID_IN%', 'opp.product_id as product_id,')
                  .replace(
                      '%PAIR_FILTER%',
                      `AND (${pairConditions.join(' OR ')})`,
                  )
                  .replace('%GROUP_IN%', 'opp.machine_id, opp.product_id, op.id')
                  .replace('%GROUP_OUT%', 'runs.machine_id, runs.product_id')
            : '';

        return this.prisma.$queryRawUnsafe<MachineProductRate[]>(
            [machineRates, pairRates].filter(Boolean).join('\nUNION ALL\n'),
        );
    }

    // Batch consumption baseline feeding the upsert form's Rendimiento tab:
    // how much material a machine consumes per hour (Rendimiento = kilos
    // consumidos / horas). Now returns one row per (machine, CONSUMED PRODUCT)
    // so `consumed_kilos` is a real per-material breakdown (the type-2 roll on
    // each consumed row), while `packed_hours` and `runs` stay MACHINE-level and
    // repeat across a machine's product rows — the tab still shows the machine
    // Rendimiento, and the borrowed packed hours cannot follow a consumed
    // product. Raw sums, not ratios, so the caller self-excludes the edited
    // production before dividing — the same self-exclusion the packed flags do.
    // (Eficiencia de corte / Rendimiento de corte real — which cross type-1 and
    // type-2 — are deferred to a placeholder in the tab pending capture cleanup.)
    //
    // THE DENOMINATOR IS THE PACKED-SIDE HOURS, not the consumed side's own hours
    // column. order_production_products_consumed carries an `hours` column that
    // the user has confirmed is wrongly captured; reading it would make the rate
    // fiction. The hours are summed from the production's packed lines on the
    // machine (opp.hours) — capture puts them on the first packed row only today,
    // so the sum equals the production total, and it keeps working untouched if
    // capture ever spreads them across rows. This is derived at READ time on
    // purpose: the consumed hours column is NOT backfilled, because COGS
    // discovery is still measuring how bad that capture is and overwriting it
    // would destroy the evidence. Using packed hours in both formulas is also
    // what makes the arithmetic tie out — Eficiencia × Rendimiento cancels
    // *consumidos* to leave packed/hours only when the same denominator runs
    // through both.
    async getMachineConsumptionRates({
        machine_ids,
        from_date,
    }: {
        machine_ids: number[];
        from_date?: string | null;
    }): Promise<MachineConsumptionRate[]> {
        const machineIds = Array.from(
            new Set(
                (machine_ids ?? [])
                    .map((id) => Number(id))
                    .filter((id) => Number.isInteger(id) && id > 0),
            ),
        );
        if (machineIds.length === 0) return [];

        const sharedFilters = this.buildSharedFilters({ from_date });

        // Two grains in one result. `consumed_kilos` is per (machine, PRODUCT) —
        // the consumed material (a type-2 roll) carried on each consumed row — so
        // the caller has a real per-material breakdown. `packed_hours` and `runs`
        // stay MACHINE-level and are repeated on every product row: hours are the
        // (borrowed, still mis-captured) packed-side denominator that can't follow
        // a consumed product, and a run is one production that consumed on the
        // machine. They are computed over the DISTINCT consuming productions so a
        // multi-product production is not double-counted across its materials.
        return this.prisma.$queryRawUnsafe<MachineConsumptionRate[]>(`
            select
                ${convertToInt('pp.machine_id', 'machine_id')},
                ${convertToInt('pp.product_id', 'product_id')},
                pp.product_name,
                pp.consumed_kilos,
                mm.consumed_hours,
                mm.packed_hours,
                ${convertToInt('mm.runs', 'runs')}
            from (
                select
                    c.machine_id,
                    c.product_id,
                    pr.external_description as product_name,
                    sum(c.consumed_kilos) as consumed_kilos
                from (
                    select
                        opc.order_production_id,
                        opc.machine_id,
                        opc.product_id,
                        sum(coalesce(opc.kilos, 0)) as consumed_kilos
                    from order_production_products_consumed opc
                    join order_productions op
                        on op.id = opc.order_production_id
                        and op.active = 1
                        ${sharedFilters}
                    where opc.active = 1
                        and opc.machine_id in (${machineIds.join(', ')})
                    group by opc.order_production_id, opc.machine_id, opc.product_id
                ) c
                left join products pr on pr.id = c.product_id
                group by c.machine_id, c.product_id, pr.external_description
            ) pp
            join (
                select
                    cm.machine_id,
                    sum(coalesce(cm.consumed_hours, 0)) as consumed_hours,
                    sum(coalesce(ph.packed_hours, 0)) as packed_hours,
                    count(distinct cm.order_production_id) as runs
                from (
                    -- One row per (consuming production, machine), carrying that
                    -- production's own consumed hours so the machine-level sum
                    -- below is a genuine per-run total, not fanned out.
                    select
                        opc.order_production_id,
                        opc.machine_id,
                        sum(coalesce(opc.hours, 0)) as consumed_hours
                    from order_production_products_consumed opc
                    join order_productions op
                        on op.id = opc.order_production_id
                        and op.active = 1
                        ${sharedFilters}
                    where opc.active = 1
                        and opc.machine_id in (${machineIds.join(', ')})
                    group by opc.order_production_id, opc.machine_id
                ) cm
                left join (
                    select
                        order_production_id,
                        machine_id,
                        sum(coalesce(hours, 0)) as packed_hours
                    from order_production_products
                    where active = 1
                        and machine_id in (${machineIds.join(', ')})
                    group by order_production_id, machine_id
                ) ph
                    on ph.order_production_id = cm.order_production_id
                    and ph.machine_id = cm.machine_id
                group by cm.machine_id
            ) mm on mm.machine_id = pp.machine_id
        `);
    }

    // Shared filter fragment builder — applied to order_productions (aliased `op`).
    // `to_date` is independently optional (omitted = up to now). `from_date` is
    // NOT: an omitted or malformed from_date falls back to HOURLY_DATA_EPOCH
    // rather than to no clause at all. An unbounded lower bound silently pulls in
    // pre-capture corridas (kilos, hours = 0) that inflate every kg/hr, and only
    // one caller ever omitted it — the grading dialog bug this branch fixes. A
    // from_date the caller DOES pass is honoured verbatim, including a deliberate
    // pre-epoch date (widen Desde into 2025 to reproduce the old inflated number).
    private buildSharedFilters({
        from_date,
        to_date,
    }: {
        from_date?: string | null;
        to_date?: string | null;
    }): string {
        const effectiveFrom =
            from_date && /^\d{4}-\d{2}-\d{2}$/.test(from_date)
                ? from_date
                : HOURLY_DATA_EPOCH;
        const parts: string[] = [`and op.start_date >= '${effectiveFrom}'`];
        if (to_date && /^\d{4}-\d{2}-\d{2}$/.test(to_date))
            parts.push(`and op.start_date <= '${to_date}'`);
        return parts.join('\n                ');
    }

    // Tab 1: one row per product for a given machine. Waste is prorated by kilo
    // share WITHOUT the employee-count divisor (that divisor only splits waste
    // among employees in the fan-out query; here we want the whole run's waste
    // attributed to the product line). kg/hr and merma % computed client-side.
    async getMachineProductPerformanceSummary({
        machine_id,
        from_date,
        to_date,
    }: {
        machine_id: number;
        from_date?: string | null;
        to_date?: string | null;
    }): Promise<MachineProductPerformanceSummary[]> {
        if (!machine_id) return [];
        const sharedFilters = this.buildSharedFilters({ from_date, to_date });
        return this.prisma.$queryRawUnsafe(`
            select
                ${convertToInt('opp.product_id', 'product_id')},
                ${convertToInt('opp.product_draft_id', 'product_draft_id')},
                coalesce(product_drafts.description, products.external_description) as product_description,
                ${convertToInt('count(distinct op.id)', 'runs')},
                sum(opp.kilos) as kilos,
                sum(coalesce(opp.hours, 0)) as hours,
                sum(coalesce(opp.groups, 0)) as \`groups\`,
                sum(
                    case
                        when pt.total_kilos > 0
                        then op.waste * (opp.kilos / pt.total_kilos)
                        else 0
                    end
                ) as waste_share_total,
                max(op.start_date) as last_run_date
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
            left join products
                on products.id = opp.product_id
                and products.active = 1
                and products.discontinued = 0
            left join product_drafts
                on product_drafts.id = opp.product_draft_id
                and product_drafts.active = 1
                and product_drafts.discontinued = 0
            join (
                select order_production_id, sum(kilos) as total_kilos
                from order_production_products
                where active = 1
                group by order_production_id
            ) pt on pt.order_production_id = op.id
            where opp.active = 1
                and opp.machine_id = ${Number(machine_id)}
                -- Retired products and drafts matched neither join above.
                and (products.id is not null or product_drafts.id is not null)
                ${sharedFilters}
            group by
                opp.product_id,
                opp.product_draft_id,
                product_drafts.description,
                products.external_description
            order by sum(opp.kilos) desc
        `);
    }

    // Tab 2: one row per machine for a given product. Symmetric transpose of
    // getMachineProductPerformanceSummary. Índice vs promedio computed client-side.
    async getProductMachinePerformanceSummary({
        product_id,
        from_date,
        to_date,
    }: {
        product_id: number;
        from_date?: string | null;
        to_date?: string | null;
    }): Promise<ProductMachinePerformanceSummary[]> {
        if (!product_id) return [];
        const sharedFilters = this.buildSharedFilters({ from_date, to_date });
        return this.prisma.$queryRawUnsafe(`
            select
                ${convertToInt('opp.machine_id', 'machine_id')},
                m.name as machine_name,
                ${convertToInt('count(distinct op.id)', 'runs')},
                sum(opp.kilos) as kilos,
                sum(coalesce(opp.hours, 0)) as hours,
                sum(coalesce(opp.groups, 0)) as \`groups\`,
                sum(
                    case
                        when pt.total_kilos > 0
                        then op.waste * (opp.kilos / pt.total_kilos)
                        else 0
                    end
                ) as waste_share_total,
                max(op.start_date) as last_run_date
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
            join machines m
                on m.id = opp.machine_id
                and m.active = 1
                and m.discontinued = 0
            join (
                select order_production_id, sum(kilos) as total_kilos
                from order_production_products
                where active = 1
                group by order_production_id
            ) pt on pt.order_production_id = op.id
            where opp.active = 1
                and opp.product_id = ${Number(product_id)}
                ${sharedFilters}
            group by opp.machine_id, m.name
            order by sum(opp.kilos) desc
        `);
    }

    // Distinct products that have at least one active run line — product picker for
    // Tab 2 (mirror of getMachineProducts without the machine filter).
    async getProductsWithRuns(): Promise<ProductWithRuns[]> {
        return this.prisma.$queryRawUnsafe(`
            select distinct
                ${convertToInt('products.id', 'id')},
                products.external_description as description,
                product_categories.name as product_category_name
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
            join products
                on products.id = opp.product_id
                and products.active = 1
                and products.discontinued = 0
            left join product_categories
                on product_categories.id = products.product_category_id
                and product_categories.active = 1
            where opp.active = 1
            order by product_categories.name, products.external_description
        `);
    }

    // Weekly audit tab: every corrida line (machine × product) whose production
    // started inside the given ISO week (Mon–Sun), optionally narrowed to one
    // order production type. Deliberately NOT filtered by a chosen machine or
    // product — the tab grades each line against its OWN machine×product baseline
    // (fetched separately via getMachineProductRates), so it must first see every
    // line in the week. One row per (production, machine, product): duplicate
    // lines of the same product on the same machine in a production are summed.
    //
    // Raw per-line figures only. bultos/hr, kg/hr, the 8 h projection, the ratio
    // grade (gradeLine) and the z-flag are all derived client-side from these
    // rows plus the rate aggregate. Waste is the line's kilo-share of the
    // production waste — the same proration the summaries use. Employees are a
    // production-level attribute, so they are comma-joined per production in a
    // subquery to avoid fanning the line rows out.
    //
    // week_start / week_end are required and validated by regex before
    // interpolation ($queryRawUnsafe); a missing or malformed bound is refused
    // rather than turned into an unbounded scan of every corrida.
    async getWeeklyAuditRuns({
        week_start,
        week_end,
        order_production_type_id,
    }: {
        week_start: string;
        week_end: string;
        order_production_type_id?: number | null;
    }): Promise<WeeklyAuditRun[]> {
        const dateRe = /^\d{4}-\d{2}-\d{2}$/;
        if (!dateRe.test(week_start ?? '') || !dateRe.test(week_end ?? '')) {
            throw new BadRequestException(
                'Se requiere un rango de semana válido (YYYY-MM-DD).',
            );
        }
        const typeId = Number(order_production_type_id);
        const typeFilter =
            Number.isInteger(typeId) && typeId > 0
                ? `and op.order_production_type_id = ${typeId}`
                : '';
        return this.prisma.$queryRawUnsafe(`
            select
                ${convertToInt('op.id', 'order_production_id')},
                op.start_date as date,
                ${convertToInt('opp.machine_id', 'machine_id')},
                m.name as machine_name,
                ${convertToInt('op.branch_id', 'branch_id')},
                coalesce(b.name, '') as branch_name,
                ${convertToInt('opp.product_id', 'product_id')},
                ${convertToInt('opp.product_draft_id', 'product_draft_id')},
                coalesce(product_drafts.description, products.external_description) as product_description,
                sum(opp.kilos) as kilos,
                sum(coalesce(opp.hours, 0)) as hours,
                sum(coalesce(opp.groups, 0)) as \`groups\`,
                sum(
                    case
                        when pt.total_kilos > 0
                        then op.waste * (opp.kilos / pt.total_kilos)
                        else 0
                    end
                ) as waste_share,
                ${convertToInt('pt.product_count', 'product_count')},
                ${convertToInt('op.shift', 'shift')},
                coalesce(emp.employee_names, '') as employee_names
            from order_production_products opp
            join order_productions op
                on op.id = opp.order_production_id
                and op.active = 1
                and op.start_date >= '${week_start}'
                and op.start_date <= '${week_end}'
                ${typeFilter}
            join machines m
                on m.id = opp.machine_id
            left join branches b
                on b.id = op.branch_id
            left join products
                on products.id = opp.product_id
            left join product_drafts
                on product_drafts.id = opp.product_draft_id
            join (
                select
                    order_production_id,
                    sum(kilos) as total_kilos,
                    ${DISTINCT_PRODUCT_COUNT} as product_count
                from order_production_products
                where active = 1
                group by order_production_id
            ) pt on pt.order_production_id = op.id
            left join (
                select
                    ope.order_production_id,
                    group_concat(
                        distinct e.fullname order by e.fullname separator ', '
                    ) as employee_names
                from order_production_employees ope
                join employees e on e.id = ope.employee_id
                where ope.active = 1
                group by ope.order_production_id
            ) emp on emp.order_production_id = op.id
            where opp.active = 1
            group by
                op.id,
                op.start_date,
                op.shift,
                opp.machine_id,
                m.name,
                op.branch_id,
                b.name,
                opp.product_id,
                opp.product_draft_id,
                product_drafts.description,
                products.external_description,
                pt.product_count,
                emp.employee_names
            order by op.start_date, m.name, product_description
        `);
    }
}

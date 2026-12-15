// Pure rules for product drafts, kept apart from the service so they can be
// tested without a database.

export interface Measurements {
    width: number;
    length: number;
    calibre: number;
}

// A draft is worth promoting when it ran at least this often in this window.
export const PROMOTION_MIN_RUNS = 3;
export const PROMOTION_WINDOW_DAYS = 90;

const DAY_IN_MS = 24 * 60 * 60 * 1000;

// The columns hold two decimals, so anything finer is the same measurement.
// Comparing whole hundredths also keeps float noise (0.1 + 0.2) out of it.
const toHundredths = (value: number): number => Math.round(value * 100);

export function haveSameMeasurements(
    a: Measurements,
    b: Measurements,
): boolean {
    return (
        toHundredths(a.width) === toHundredths(b.width) &&
        toHundredths(a.length) === toHundredths(b.length) &&
        toHundredths(a.calibre) === toHundredths(b.calibre)
    );
}

// Names are whatever the person typed, so they never decide whether two drafts
// are the same thing. Only the measurements do.
export function findSameMeasurements<T extends Measurements>(
    drafts: T[],
    candidate: Measurements,
): T | null {
    return (
        drafts.find((draft) => haveSameMeasurements(draft, candidate)) ?? null
    );
}

export function formatMeasurements({
    width,
    length,
    calibre,
}: Measurements): string {
    return `${width} x ${length} cal. ${calibre}`;
}

export function getMeasurementErrors({
    width,
    length,
    calibre,
}: Measurements): string[] {
    const errors: string[] = [];
    if (!(width > 0)) errors.push('El ancho del borrador es requerido');
    if (!(length > 0)) errors.push('El largo del borrador es requerido');
    if (!(calibre > 0)) errors.push('El calibre del borrador es requerido');
    return errors;
}

export interface DraftRunLine {
    order_production_id: number;
    kilos: number;
    start_date: Date | null;
}

// A run counts once even when the draft was made on two machines in it.
export function summarizeDraftUsage(
    lines: DraftRunLine[],
    now: Date,
): {
    runs: number;
    kilos: number;
    last_start_date: Date | null;
    suggest_promotion: boolean;
} {
    const windowStart = now.getTime() - PROMOTION_WINDOW_DAYS * DAY_IN_MS;
    const runs = new Set<number>();
    const recentRuns = new Set<number>();
    let kilos = 0;
    let last_start_date: Date | null = null;

    for (const line of lines) {
        runs.add(line.order_production_id);
        kilos += line.kilos;
        if (!line.start_date) continue;
        if (line.start_date.getTime() >= windowStart) {
            recentRuns.add(line.order_production_id);
        }
        if (!last_start_date || line.start_date > last_start_date) {
            last_start_date = line.start_date;
        }
    }

    return {
        runs: runs.size,
        kilos,
        last_start_date,
        suggest_promotion: recentRuns.size >= PROMOTION_MIN_RUNS,
    };
}

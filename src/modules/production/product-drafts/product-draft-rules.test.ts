import {
    findSameMeasurements,
    getMeasurementErrors,
    haveSameMeasurements,
    PROMOTION_WINDOW_DAYS,
    summarizeDraftUsage,
} from './product-draft-rules';

const base = { width: 40, length: 60, calibre: 32 };

describe('haveSameMeasurements', () => {
    it('matches when width, length and calibre are all equal', () => {
        expect(haveSameMeasurements(base, { ...base })).toBe(true);
    });

    it.each(['width', 'length', 'calibre'] as const)(
        'tells two drafts apart by %s alone',
        (field) => {
            expect(
                haveSameMeasurements(base, {
                    ...base,
                    [field]: base[field] + 1,
                }),
            ).toBe(false);
        },
    );

    it('ignores differences finer than the two decimals stored', () => {
        expect(
            haveSameMeasurements(
                { ...base, calibre: 0.1 + 0.2 },
                { ...base, calibre: 0.3 },
            ),
        ).toBe(true);
        expect(
            haveSameMeasurements(
                { ...base, calibre: 32.01 },
                { ...base, calibre: 32.02 },
            ),
        ).toBe(false);
    });
});

describe('findSameMeasurements', () => {
    it('finds the match whatever it is called', () => {
        const drafts = [
            { ...base, calibre: 30, description: 'Bolsa 40x60' },
            { ...base, description: 'otro nombre' },
        ];
        expect(findSameMeasurements(drafts, base)?.description).toBe(
            'otro nombre',
        );
    });

    it('returns null when nothing matches', () => {
        expect(
            findSameMeasurements([{ ...base, length: 61 }], base),
        ).toBeNull();
    });
});

describe('getMeasurementErrors', () => {
    it('requires all three to be above zero', () => {
        expect(getMeasurementErrors(base)).toEqual([]);
        expect(
            getMeasurementErrors({ width: 0, length: NaN, calibre: -1 }),
        ).toHaveLength(3);
    });
});

describe('summarizeDraftUsage', () => {
    const now = new Date('2026-12-15T12:00:00Z');
    const line = (order_production_id: number, date: string, kilos = 10) => ({
        order_production_id,
        kilos,
        start_date: new Date(`${date}T00:00:00Z`),
    });

    it('counts a run once even when it used two machines', () => {
        const usage = summarizeDraftUsage(
            [line(1, '2026-12-01'), line(1, '2026-12-01'), line(2, '2026-12-05')],
            now,
        );
        expect(usage.runs).toBe(2);
        expect(usage.kilos).toBe(30);
        expect(usage.last_start_date).toEqual(new Date('2026-12-05T00:00:00Z'));
        expect(usage.suggest_promotion).toBe(false);
    });

    it('suggests promotion at three recent runs', () => {
        expect(
            summarizeDraftUsage(
                [
                    line(1, '2026-12-01'),
                    line(2, '2026-12-05'),
                    line(3, '2026-12-10'),
                ],
                now,
            ).suggest_promotion,
        ).toBe(true);
    });

    it(`ignores runs older than ${PROMOTION_WINDOW_DAYS} days`, () => {
        expect(
            summarizeDraftUsage(
                [
                    line(1, '2026-01-01'),
                    line(2, '2026-12-05'),
                    line(3, '2026-12-10'),
                ],
                now,
            ).suggest_promotion,
        ).toBe(false);
    });

    it('handles a draft that was never made', () => {
        expect(summarizeDraftUsage([], now)).toEqual({
            runs: 0,
            kilos: 0,
            last_start_date: null,
            suggest_promotion: false,
        });
    });
});

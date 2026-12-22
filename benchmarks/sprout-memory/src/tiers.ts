import type {CaseId} from './contracts';
import type {LoadedFixture} from './fixtures';

export type BenchmarkTier = 'smoke' | 'nightly' | 'release';

export const BENCHMARK_TIERS: readonly BenchmarkTier[] = ['smoke', 'nightly', 'release'];

export function caseKeyOf(id: CaseId): string {
    return typeof id === 'number' ? id.toString().padStart(4, '0') : id;
}

export function selectTierFixtures(options: {
    fixtures: readonly LoadedFixture[];
    tier: BenchmarkTier;
    caseIds?: readonly string[];
}): LoadedFixture[] {
    const requested = new Set((options.caseIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0));
    const byTier = options.fixtures.filter(({fixture}) => fixture.tier.includes(options.tier));
    const selected = requested.size === 0
        ? byTier
        : byTier.filter(({fixture}) => requested.has(String(fixture.id)));
    if (requested.size > 0) {
        const known = new Set(byTier.map(({fixture}) => String(fixture.id)));
        const missing = [...requested].filter((id) => !known.has(id));
        if (missing.length > 0) {
            throw new Error(
                `No ${options.tier}-tier case matches --case ${missing.join(', ')}`,
            );
        }
    }
    return [...selected].sort((left, right) =>
        caseKeyOf(left.fixture.id).localeCompare(caseKeyOf(right.fixture.id)));
}

/** The smoke tier is a single trial per cell; wider tiers honour the fixture's own count. */
export function trialCountForTier(tier: BenchmarkTier, fixtureTrials: number): number {
    if (tier === 'smoke') return Math.min(1, fixtureTrials);
    return fixtureTrials;
}

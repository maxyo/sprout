/**
 * Defaults that `AppConfig` needs and the memory feature also uses.
 *
 * They live in their own leaf module because `app.config.ts` is imported by almost
 * everything, including every package test project. Importing them from the retention or
 * projection modules dragged `memory-graph-schema.ts` — and through it the TypeGraph
 * library — into every one of those programs, and the package test tsconfigs have no path
 * mapping for it. The failure surfaced as an unrelated "cannot find module
 * @nicia-ai/typegraph/core" in `packages/core`'s test build.
 *
 * Nothing here may import anything but constants.
 */

/** Age at which a memory entry's stated importance has decayed by half, in days. */
export const DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS = 90;

/** Identical run failures required before a lesson is projected. */
export const DEFAULT_MEMORY_PROJECTION_REPEATED_FAILURE_THRESHOLD = 2;

/** Maximum importance persisted by the engine-owned projection write path. */
export const DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE = 0.25;

/** Fast provider models used for bounded per-turn extraction. */
export const DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI = 'gpt-6-luna';
export const DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_ANTHROPIC = 'claude-haiku-5-5';

/** Balanced provider models used for reconciliation and, by default, consolidation. */
export const DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_OPENAI = 'gpt-6.1-sol';
export const DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_ANTHROPIC = 'claude-sonnet-5-5';

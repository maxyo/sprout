import {createHash} from 'node:crypto';

/**
 * Event-driven projection: shared vocabulary and the pure helpers every
 * listener in this directory builds its entries from.
 *
 * The rules the whole directory is written to, stated once here because they
 * are easier to break than to notice:
 *
 * 1. **Never a mirror.** Nothing projected here duplicates state an
 *    authoritative table already owns. A run's status lives in `workflow_runs`,
 *    a schedule's state in `scheduled_workflows`, an issue's state in its tracker.
 *    What memory carries is the meaning plus a pointer back, and where a kind
 *    genuinely has to hold observed state it is a *dated* observation written
 *    with `observedAt` and `volatility: 'live'` so retention can retire it.
 * 2. **Never `agent_explicit`.** Every write goes out through
 *    `MemoryService.rememberForProjection` under a workflow origin, so the engine
 *    stamps `sourceKind: 'projection'`. Retention protects `agent_explicit`, and
 *    an automatic writer must not be able to mint entries a person's own
 *    request could not be told apart from.
 * 3. **Converge, never accumulate.** Object-like entries use a natural key
 *    derived from the thing they describe. Keyless events and assertions rely
 *    on the projection invocation's deterministic idempotency key, so a
 *    redelivery lands on the same node without inventing semantic identity.
 * 4. **No model calls.** Everything here is a deterministic transform of data
 *    the runtime already committed.
 */

/** One tap, one config flag. See `memory.projection.*` in `AppConfig`. */
export const MEMORY_PROJECTION_LISTENERS = [
    'workflow_runs',
    'approvals',
    'triggers',
    'schedules',
] as const;

export type MemoryProjectionListener = typeof MEMORY_PROJECTION_LISTENERS[number];

/**
 * Why a projection wrote nothing. Bounded because it is a metric label: an
 * unbounded reason would make the counter a cardinality bomb.
 */
export const MEMORY_PROJECTION_SKIP_REASONS = [
    'no_team',
    'no_content',
    'unsupported_source',
    'source_unavailable',
    'unsafe_content',
] as const;

export type MemoryProjectionSkipReason = typeof MEMORY_PROJECTION_SKIP_REASONS[number];

export {DEFAULT_MEMORY_PROJECTION_REPEATED_FAILURE_THRESHOLD} from '../memory-tuning-defaults';

/** `MemoryKeySchema` allows exactly this, and rejects anything else outright. */
const MAX_MEMORY_KEY_LENGTH = 128;
const KEY_DIGEST_LENGTH = 12;

/**
 * A natural key for object-like projections that is readable and collision-free.
 *
 * The readable half is a kebab slug of the identifying parts, which is what
 * makes the entry legible in a search result. The digest half is what makes it
 * a *key*: the slug drops everything outside `[a-z0-9]`, so two subjects that
 * differ only in punctuation, case or script would otherwise slug identically
 * and silently converge into one entry. The digest is taken over the raw parts
 * before slugging, so it separates them again, and it survives truncation of
 * an over-long slug.
 */
export function memoryProjectionKey(prefix: string, ...parts: readonly string[]): string {
    const digest = createHash('sha256')
        .update([prefix, ...parts].join('\u0000'))
        .digest('hex')
        .slice(0, KEY_DIGEST_LENGTH);
    const slug = slugify(parts.join('-'));
    const budget = MAX_MEMORY_KEY_LENGTH - prefix.length - KEY_DIGEST_LENGTH - 2;
    if (slug.length === 0 || budget <= 0) return `${prefix}-${digest}`;
    const head = trimSlug(slug.slice(0, budget));
    return head.length === 0 ? `${prefix}-${digest}` : `${prefix}-${head}-${digest}`;
}

function slugify(value: string): string {
    return trimSlug(value.toLowerCase().replace(/[^a-z0-9]+/gu, '-'));
}

function trimSlug(value: string): string {
    return value.replace(/^-+/u, '').replace(/-+$/u, '');
}

/**
 * Cuts a value to a contract's declared maximum without ever exceeding it.
 *
 * The ellipsis costs a character, so it is only added when there is room for
 * it: a maximum of one leaves none, and a value that overran it would come back
 * two characters long and fail the very validation this exists to satisfy.
 */
export function clampText(value: string, max: number): string {
    const normalized = value.replace(/\s+/gu, ' ').trim();
    if (normalized.length <= max) return normalized;
    if (max <= 1) return normalized.slice(0, Math.max(0, max));
    return `${normalized.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The identity of a failure, stable across the parts of a message that change
 * every time. Ids, timestamps and numbers are erased before hashing, so "the
 * same thing broke again" hashes the same and a `RunLesson` is written once
 * instead of once per run.
 */
export function failureSignature(workflowName: string, error: string | null): string {
    return createHash('sha256')
        .update(`${workflowName}\u0000${normalizeFailureText(error ?? '')}`)
        .digest('hex')
        .slice(0, 16);
}

export function normalizeFailureText(text: string): string {
    return text
        .toLowerCase()
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
        // Timestamps first and whole: erasing their digits one run at a time
        // would leave the separators behind and make two identical failures at
        // different moments hash differently, which is the failure this
        // function exists to prevent.
        .replace(
            /\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/gu,
            '<time>',
        )
        .replace(/\b[0-9a-f]{12,}\b/gu, '<hash>')
        .replace(/\d+(?:[.,]\d+)*/gu, '<n>')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 500);
}

/** An RFC 3339 instant, or the fallback when the source had nothing usable. */
export function isoInstant(
    value: string | Date | null | undefined,
    fallback: string,
): string {
    if (value === null || value === undefined) return fallback;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

/** Tags are a bounded, deduplicated, contract-legal list. */
export function projectionTags(...values: readonly (string | null | undefined)[]): string[] {
    const tags: string[] = [];
    for (const value of values) {
        if (value === null || value === undefined) continue;
        const tag = clampText(value, 64);
        if (tag.length === 0 || tags.includes(tag)) continue;
        tags.push(tag);
        if (tags.length === 32) break;
    }
    return tags;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Parses JSON that a database column holds, never throwing on bad content. */
export function parseJsonRecord(value: string | null): Record<string, unknown> | null {
    if (value === null || value.trim().length === 0) return null;
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

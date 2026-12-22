import {z} from '@sprout/sdk/package';

/**
 * A stable, human-readable natural key. Lowercase kebab-case is enforced here
 * rather than normalized silently, so a differently cased spelling is a visible
 * validation error instead of a second entry for the same subject.
 *
 * Every entity that carries one declares it as a **required** field. The graph
 * store treats NULL as a value inside a uniqueness constraint, so an optional
 * identity field would let two null-keyed rows collide and silently reduce the
 * whole kind to a single row.
 */
export const MemoryKeySchema = z.string().trim().min(1).max(128)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, 'must be a lowercase kebab-case slug');

/**
 * A natural key issued by a source system rather than coined here:
 * `<namespace>:<opaque>`, such as `jira:PROJ-14`. Provider keys are not
 * kebab-case slugs, so `MemoryKeySchema` cannot carry them.
 *
 * This mirrors the task contract's key format deliberately instead of importing
 * it. A memory kind bound to a live business contract inherits every future
 * change to that contract, and adding a required property to a kind that
 * already holds rows is a migration the store refuses. Pinning the format here
 * is what lets the contract evolve without taking memory down at boot; if the
 * two ever have to diverge, that divergence is a new schema version, not an
 * edit to this one.
 */
export const MemorySourceKeySchema = z.string()
    .min(1)
    .max(512)
    .regex(/^[^:\s]+:[^\s]+$/u, 'must contain a non-empty namespace and opaque key');

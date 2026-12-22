import {defineEntity, z} from '@sprout/sdk/package';
import type {SproutEntity} from '@sprout/sdk/package';
import type {TaskReference} from '../contracts/core-contracts';
import type {Task} from '../contracts/task-definition';
import type {TaskProfile} from '../contracts/task-taxonomy';
import {MEMORY_OBSERVATION_SHAPE} from './knowledge-entities';
import {MemoryKeySchema, MemorySourceKeySchema} from './memory-key';

/**
 * Stable memory projections of the task aggregate.
 *
 * `Task` and `TaskProfile` are memory kinds bound by `contractId` to the live
 * task contracts. Those contracts move with the workflow DSL, memory evolution
 * is additive-only, and adding a required property to a kind that already holds
 * rows is a `MigrationError` the store refuses to apply. A contract that is free
 * to change and a materialized schema that is not cannot be the same schema, so
 * every kind declared here owns its shape outright: it imports the contract only
 * as a *type*, to prove the projection is total, and never as a schema.
 *
 * **`schemaVersion` is the whole point.** It is `z.literal(1)` and it stays
 * `z.literal(1)` forever. When the shape has to change in a way that is not an
 * added optional property, the answer is a **new entity** — `MemoryTaskV2`,
 * `sprout://entities/memory-task-v2`, `schemaVersion: z.literal(2)` — declared
 * beside this one, with a backfill that supersedes the V1 rows. It is never a
 * mutation of the kind below. The literal is what lets a reader of a stored row
 * know which shape it was written against without guessing.
 *
 * Two rules follow the knowledge kinds and hold here for the same reasons:
 *
 * 1. **No `z.enum` for a vocabulary that might grow.** Adding a member changes
 *    the serialized property type, and a property type change on a populated
 *    kind is a migration failure. Vocabularies are `z.string()` plus an exported
 *    `readonly` array, so the service boundary rejects an unknown value while
 *    the schema keeps migrating additively.
 * 2. **Memory is a hint, not a mirror.** A projection carries a task's identity
 *    and meaning plus its status as a *dated observation* — never a second copy
 *    of the aggregate. Acceptance criteria, requirements, constraints,
 *    decisions, dependencies and artifacts stay where they are authoritative
 *    and are deliberately absent below.
 */

export const MEMORY_TASK_ENTITY_ID = 'sprout://entities/memory-task';
export const MEMORY_TASK_PROFILE_ENTITY_ID = 'sprout://entities/memory-task-profile';

/** The schema version every kind in this file is pinned to. */
export const MEMORY_TASK_SCHEMA_VERSION = 1;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const MEMORY_TASK_KINDS = [
    'bug',
    'feature',
    'refactor',
    'dependency',
    'operations',
    'documentation',
    'research',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const MEMORY_TASK_SCOPES = [
    'local',
    'component',
    'cross_component',
    'system',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const MEMORY_TASK_CRITICALITIES = ['low', 'medium', 'high'] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const MEMORY_TASK_CONFIDENCE_LEVELS = [
    'low',
    'medium',
    'high',
    'very_high',
] as const;

const MAX_MEMORY_TASK_SUMMARY = 8_000;

function vocabulary(values: readonly string[]): string {
    return values.join(' | ');
}

/**
 * The dated-observation half of a projection. `statusRaw` is meaningless without
 * it: a status with no time is not a fact, and a stored one that is quoted
 * without its moment is worse than no status at all.
 */
const ObservedAtSchema = z.iso.datetime({offset: true})
    .describe(
        'RFC 3339 moment the observed fields on this record — "statusRaw" above all — were '
        + 'seen to be true. Required: a status without a time is not a fact.',
    );

/**
 * A remembered task: enough to recognise it, reach it, and say what was last
 * seen of it. The task aggregate remains authoritative for everything else.
 */
export const MemoryTaskV1Schema = z.object({
    schemaVersion: z.literal(MEMORY_TASK_SCHEMA_VERSION)
        .describe(
            'Shape version of this record. Always 1 for this kind: a different shape is a '
            + 'different entity (MemoryTaskV2), never a change to this one.',
        ),
    key: MemorySourceKeySchema
        .describe('The task key, verbatim: "<namespace>:<opaque>". Identity of this record.'),
    title: z.string().trim().min(1).max(300)
        .describe('The task title, as the tracker shows it.'),
    summary: z.string().trim().min(1).max(MAX_MEMORY_TASK_SUMMARY).optional()
        .describe(
            'What the task is about, in prose. A compressed hint for recall, not the '
            + 'authoritative description.',
        ),
    statusRaw: z.string().trim().min(1).max(64).optional()
        .describe(
            'Where the task stood **as of `observedAt`**, verbatim from whoever reported it. '
            + 'Not authoritative and never to be quoted without its `observedAt`; the tracker '
            + 'owns the real state.',
        ),
    provider: z.string().trim().min(1).max(128)
        .describe('Namespace of the task key: which system issued it, such as "jira".'),
    externalId: z.string().trim().min(1).max(512)
        .describe('Opaque half of the task key, as the issuing system writes it.'),
    url: z.string().trim().min(1).max(2_048).optional()
        .describe('Link that opens the task in the system that owns it.'),
    ownerKey: MemoryKeySchema.optional()
        .describe('Slug of the Person who owns the task, when one is known.'),
    projectKey: MemoryKeySchema.optional()
        .describe('Slug of the Project the task belongs to, when one is known.'),
    sourceUpdatedAt: z.iso.datetime({offset: true}).optional()
        .describe('RFC 3339 moment the source task was last updated, as the source reports it.'),
    observedAt: ObservedAtSchema,
}).strict();

export type MemoryTaskV1 = z.infer<typeof MemoryTaskV1Schema>;

/**
 * A remembered classification of a task. Holds the four judgements and nothing
 * else: the classification evidence stays with the profile contract, which is
 * where it can be audited.
 */
export const MemoryTaskProfileV1Schema = z.object({
    schemaVersion: z.literal(MEMORY_TASK_SCHEMA_VERSION)
        .describe(
            'Shape version of this record. Always 1 for this kind: a different shape is a '
            + 'different entity (MemoryTaskProfileV2), never a change to this one.',
        ),
    taskKey: MemorySourceKeySchema
        .describe('The key of the task this profile classifies. Identity of this record.'),
    kind: z.string().trim().min(1).max(64)
        .describe(`What sort of work the task is. Closed vocabulary: ${vocabulary(MEMORY_TASK_KINDS)}.`),
    scope: z.string().trim().min(1).max(64)
        .describe(`How far the change reaches. Closed vocabulary: ${vocabulary(MEMORY_TASK_SCOPES)}.`),
    criticality: z.string().trim().min(1).max(32)
        .describe(
            'How much is at stake. Closed vocabulary: '
            + `${vocabulary(MEMORY_TASK_CRITICALITIES)}.`,
        ),
    confidence: z.string().trim().min(1).max(32)
        .describe(
            'How sure the classifier was. Closed vocabulary: '
            + `${vocabulary(MEMORY_TASK_CONFIDENCE_LEVELS)}.`,
        ),
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type MemoryTaskProfileV1 = z.infer<typeof MemoryTaskProfileV1Schema>;

/**
 * What a projection cannot read off the task contract.
 *
 * The task contract carries no status, no owner and no project: those come from
 * whatever observed the task. Everything here is optional, so the projection
 * stays callable with the task alone.
 */
export type MemoryTaskObservation = Readonly<{
    observedAt: string;
    sourceUpdatedAt?: string;
    statusRaw?: string;
    ownerKey?: string;
    projectKey?: string;
}>;

/** What a profile projection cannot read off the profile contract. */
export type MemoryTaskProfileObservation = Readonly<{
    observedAt?: string;
}>;

/**
 * Projects a task onto its stable memory shape.
 *
 * Total over the task contract's required fields: `key`, `title`, `description`
 * and `references` are all that is read, and each of them is required by the
 * contract. Nothing optional is assumed to be present and
 * nothing is cast. When the contract grows a field, this function keeps
 * compiling and keeps producing a valid `MemoryTaskV1` — which is the whole
 * reason the projection exists.
 *
 * Observation timestamps are supplied explicitly because the provider-neutral
 * task contract does not carry source lifecycle metadata. The projection may
 * not invent a clock reading.
 */
export function projectTaskToMemoryV1(
    task: Task,
    observation: MemoryTaskObservation,
): MemoryTaskV1 {
    const separator = task.key.indexOf(':');
    const provider = task.key.slice(0, separator);
    const externalId = task.key.slice(separator + 1);
    const summary = task.description.trim().slice(0, MAX_MEMORY_TASK_SUMMARY).trim();
    const urlReference = task.references.find(
        (reference): reference is Extract<TaskReference, {kind: 'url'}> => reference.kind === 'url',
    );
    const url = urlReference?.url;

    return {
        schemaVersion: MEMORY_TASK_SCHEMA_VERSION,
        key: task.key,
        title: task.title,
        ...(summary.length > 0 ? {summary} : {}),
        ...(observation.statusRaw === undefined ? {} : {statusRaw: observation.statusRaw}),
        provider,
        externalId,
        ...(url === undefined ? {} : {url}),
        ...(observation.ownerKey === undefined ? {} : {ownerKey: observation.ownerKey}),
        ...(observation.projectKey === undefined ? {} : {projectKey: observation.projectKey}),
        ...(observation.sourceUpdatedAt === undefined
            ? {}
            : {sourceUpdatedAt: observation.sourceUpdatedAt}),
        observedAt: observation.observedAt,
    };
}

/**
 * Projects a task profile onto its stable memory shape.
 *
 * Total over the profile contract's required fields. The four judgements are
 * copied as plain strings on purpose: the contract states them as enums, and an
 * enum on a populated memory kind cannot gain a member without a migration
 * failure. The vocabularies above are what a caller validates against.
 */
export function projectTaskProfileToMemoryV1(
    profile: TaskProfile,
    observation: MemoryTaskProfileObservation = {},
): MemoryTaskProfileV1 {
    return {
        schemaVersion: MEMORY_TASK_SCHEMA_VERSION,
        taskKey: profile.taskKey,
        kind: profile.kind,
        scope: profile.scope,
        criticality: profile.criticality,
        confidence: profile.confidence,
        ...(observation.observedAt === undefined ? {} : {observedAt: observation.observedAt}),
    };
}

export const MEMORY_PROJECTION_ENTITIES: readonly SproutEntity[] = Object.freeze([
    defineEntity({
        id: MEMORY_TASK_ENTITY_ID,
        name: 'MemoryTask',
        memoryGuidance: {
            write: ['Preserve the exact task key, source URL and observation time. Do not copy transient execution details.'],
            recall: ['Quote remembered status with observedAt or re-check the tracker.'],
            update: ['Update the same task only from a newer observation; preserve previous recorded history.'],
        },
        contextSubject: {fields: ['key', 'title']},
        description:
            'A remembered task under a memory-owned schema, plus a dated observation of the '
            + 'status someone reported for it. Decoupled from the live task contract on purpose.',
        schema: MemoryTaskV1Schema,
        searchable: ['title', 'summary'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'summary'},
        retention: {quarantine: 'protected'},
        model: {visibility: 'visible', write: 'denied'},
        identity: ['key'],
    }),
    defineEntity({
        id: MEMORY_TASK_PROFILE_ENTITY_ID,
        name: 'MemoryTaskProfile',
        memoryGuidance: {
            write: ['Project the classification of one exact task with its source observation; do not invent missing classifications.'],
            recall: ['Use as a dated hint, not as the authoritative task contract.'],
            update: ['Keep taskKey stable and retain uncertainty when replacing a classification.'],
        },
        description:
            'A remembered classification of a task — kind, scope, criticality, confidence — '
            + 'under a memory-owned schema rather than the live task-profile contract.',
        schema: MemoryTaskProfileV1Schema,
        retention: {quarantine: 'protected'},
        model: {visibility: 'visible', write: 'denied'},
        identity: ['taskKey'],
    }),
]);

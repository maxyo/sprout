import {MemoryDeliveryReferenceSchema} from '../../shared/contracts/memory-delivery';
import {type ToolMetadata} from '@sprout/sdk';
import {z} from 'zod';
import {MEMORY_CANDIDATE_DIRECTIONS} from './memory-candidate';
import {DEFAULT_MEMORY_CANDIDATE_MAX_COUNT} from './memory-candidate-compiler';
import {MEMORY_REVIEW_CONFIRMABLE_ENTITIES, MemoryEvidenceRefSchema} from '../../shared/contracts/memory-evidence';
import {MemoryFilterSchema} from './memory-dimensions';
import {MemoryRememberConflictSchema, MemoryRememberPreconditionsSchema} from './memory-remember-precondition';
import {
    MEMORY_FORGET_MODES,
    MEMORY_TRUST_TIERS,
    MEMORY_VOLATILITIES,
    MemoryObservedAtSchema,
    MemoryEdgeSchema,
    MemoryLifecycleMarkerSchema,
    MemoryNodeRefSchema,
    MemoryNodeSchema,
    MemorySaveResultSchema,
    MemorySearchHitSchema,
} from './memory.contracts';

export const MEMORY_RECALL_TOOL_INPUT_CONTRACT_ID =
    'sprout://contracts/memory-workflow-recall-input';
export const MEMORY_RECALL_TOOL_OUTPUT_CONTRACT_ID =
    'sprout://contracts/memory-workflow-recall-output';
export const MEMORY_REMEMBER_TOOL_INPUT_CONTRACT_ID =
    'sprout://contracts/memory-workflow-remember-request';
export const MEMORY_REMEMBER_TOOL_OUTPUT_CONTRACT_ID =
    'sprout://contracts/memory-workflow-remember-result';
export const MEMORY_CONFIRM_TOOL_INPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-confirm-input';
export const MEMORY_CONFIRM_TOOL_OUTPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-confirm-output';
export const MEMORY_CORRECT_TOOL_INPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-correct-input';
export const MEMORY_CORRECT_TOOL_OUTPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-correct-output';
export const MEMORY_FORGET_TOOL_INPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-forget-input';
export const MEMORY_FORGET_TOOL_OUTPUT_CONTRACT_ID =
    'sprout://contracts/memory-tool-forget-output';

const EntityNameInput = z.string().min(1).max(64);
const RelationNameInput = z.string().min(1).max(64);
const NodeIdInput = z.string().min(1).max(256);
const CandidateRefInput = z.string().trim().min(1).max(128);
const MemoryPayloadFieldInput = z.string().trim().min(1).max(128);
const RecordedInstantInput = z.string()
    .regex(/^r1:[0-9]{16}:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u)
    .max(64);

/**
 * What the writer claims about what it is writing. Everything here is the
 * caller's own judgement about its own entry; nothing here decides who may see
 * it, which is why it can be stated at all.
 */
const EntryIntentInput = z.object({
    importance: z.number().min(0).max(1).optional().describe(
        'How much this deserves to surface, 0 to 1. Ranking uses it. Reserve high '
        + 'values for things that change how you should answer, not for things that '
        + 'are merely true.',
    ),
    confidence: z.number().min(0).max(1).optional().describe(
        'How sure you are the statement is correct, 0 to 1.',
    ),
    trustTier: z.enum(MEMORY_TRUST_TIERS).optional().describe(
        'observed: the system saw it. asserted: a person stated it. '
        + 'verified: it was checked against a live source.',
    ),
    observedAt: MemoryObservedAtSchema.optional().describe(
        'ISO instant the fact was observed, when it differs from now. Required in '
        + 'spirit for anything that can change — a task status is a dated '
        + 'observation, never a timeless fact.',
    ),
    volatility: z.enum(MEMORY_VOLATILITIES).optional().describe(
        'stable: expected to stay true. live: a current-state observation that goes '
        + 'stale within hours and will be retired automatically. ephemeral: only '
        + 'meaningful in this conversation.',
    ),
}).strict();

const NodeRefInput = z.object({
    entity: EntityNameInput.describe('Entity kind of the referenced memory entry.'),
    id: NodeIdInput.describe('Identifier of the referenced memory entry.'),
}).strict();

const CandidateTargetInput = z.union([
    z.object({
        candidateRef: CandidateRefInput.describe(
            'Ref of another candidate in this same remember batch.',
        ),
    }).strict(),
    NodeRefInput,
]);

const CandidateRelationInput = z.object({
    relation: RelationNameInput.describe('Declared relation kind.'),
    direction: z.enum(MEMORY_CANDIDATE_DIRECTIONS).describe(
        'Direction relative to this candidate.',
    ),
    target: CandidateTargetInput,
    data: z.record(z.string(), z.json()).optional().describe(
        'Relation payload. The active relation contract validates it at execution time.',
    ),
}).strict();

const CandidateSubjectInput = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('team'),
    }).strict(),
    z.object({
        kind: z.literal('refs'),
        refs: z.array(z.union([
            CandidateTargetInput,
            z.literal('current_user'),
        ])).min(1).max(16),
    }).strict(),
]);

const CandidateInput = z.object({
    ref: CandidateRefInput.describe('Unique reference within this remember batch.'),
    entity: EntityNameInput.describe('Entity kind from the active memory contract.'),
    data: z.record(z.string(), z.json()).describe(
        'Entity payload. The active entity contract validates it at execution time.',
    ),
    attribute: z.string().trim().min(1).max(128).optional().describe(
        'For a claim entity, the stable subject attribute being asserted. '
        + 'Name the attribute, not its value.',
    ),
    subject: CandidateSubjectInput.optional().describe(
        'For a claim entity, the concrete graph subject. Use current_user, an exact '
        + 'memory node reference, or the internal root of the current team.',
    ),
    evidenceRefs: z.array(MemoryEvidenceRefSchema).max(32).optional().describe(
        'Only source handles supplied by the current runtime evidence registry; never invent references.',
    ),
    relations: z.array(CandidateRelationInput).max(32).default([]).describe(
        'Relations to other candidates in the batch or existing memory entries.',
    ),
}).strict();

export const MemoryRecallInputSchema = z.object({
    query: z.string().trim().min(1).max(1_000).optional().describe(
        'Natural-language query. Write it as words, not FTS5 syntax: the server '
        + 'normalizes, drops stopwords and prefix-expands each term itself. '
        + 'Mutually exclusive with anchor; exactly one of the two is required.',
    ),
    anchor: NodeRefInput.optional().describe(
        'Recall one exact entry and its readable neighbourhood instead of searching. '
        + 'Use the entity and id from an earlier recall. Mutually exclusive with query.',
    ),
    entities: z.array(EntityNameInput).min(1).max(50)
        .refine((entities) => new Set(entities).size === entities.length, {
            message: 'Memory recall entity kinds must not repeat.',
        })
        .optional().describe(
        'Restrict recall to these entity kinds.',
    ),
    filter: MemoryFilterSchema.optional().describe(
        'Exact equality on payload identity fields shared by all selected entities, validated by their schemas. '
        + 'Applied before search top-k; unavailable with anchor. Team ownership is enforced by the graph boundary.',
    ),
    limit: z.int().min(1).max(200).optional().describe(
        'Maximum number of hits, capped by memory.searchMaxResults.',
    ),
    fields: z.array(MemoryPayloadFieldInput).min(1).max(64)
        .refine((fields) => new Set(fields).size === fields.length, {
            message: 'Memory recall payload fields must not repeat.',
        })
        .optional().describe(
        'Return only these top-level payload fields in hits and relation nodes. '
        + 'The entry identity, ranking and dates remain available. Use a short field such '
        + 'as title for discovery, then anchor the chosen entry and request its detail field. '
        + 'An omitted fields list preserves the complete payload.',
    ),
    includeRelations: z.boolean().default(false).describe(
        'Also return a bounded set of readable direct relations for recalled entries.',
    ),
    includeContract: z.boolean().default(false).describe(
        'Also return the active candidate JSON Schema and its definition digest. '
        + 'Use this before memory_remember. Set entities as well when you already know '
        + 'the kind you intend to write: the whole catalogue does not fit one result, '
        + 'and whatever did not fit comes back as contract.omittedEntities.',
    ),
    validAt: z.iso.datetime({offset: true}).max(64).optional().describe(
        'Valid-time ISO instant: recall what was true in the world then. This is the '
        + 'coordinate for user questions such as what value applied last month.',
    ),
    asOf: RecordedInstantInput.optional().describe(
        'Opaque recorded-time checkpoint previously captured from this team graph. '
        + 'Recall what the database had recorded at that commit. Use this for diagnostics, '
        + 'not as a substitute for validAt.',
    ),
}).strict().check((context) => {
    const hasQuery = context.value.query !== undefined;
    const hasAnchor = context.value.anchor !== undefined;
    if (hasQuery === hasAnchor) {
        context.issues.push({
            code: 'custom',
            input: context.value,
            path: ['query'],
            message: 'Memory recall requires exactly one of query or anchor.',
        });
    }
    const historical = context.value.asOf !== undefined || context.value.validAt !== undefined;
    if (historical && hasAnchor) {
        context.issues.push({
            code: 'custom',
            input: context.value,
            path: [context.value.asOf === undefined ? 'validAt' : 'asOf'],
            message: 'Historical memory recall accepts a query, not an anchor.',
        });
    }
    if (historical && context.value.includeRelations) {
        context.issues.push({
            code: 'custom',
            input: context.value,
            path: ['includeRelations'],
            message: 'Historical memory recall cannot expand current relations.',
        });
    }
});

const MemoryRecallRelationSchema = z.object({
    source: MemoryNodeRefSchema,
    relation: z.string().min(1),
    direction: z.enum(['out', 'in']),
    node: MemoryNodeSchema,
}).strict();

export const MemoryRecallOutputSchema = z.object({
    hits: z.array(MemorySearchHitSchema).max(200),
    relations: z.array(MemoryRecallRelationSchema).max(200).optional(),
    lifecycleMarkers: z.array(MemoryLifecycleMarkerSchema).max(200).default([]).describe(
        'Payload-free lifecycle warnings for readable entries. A marker may be derived '
        + 'from a related entry outside the caller entity allowlist; that related entity kind, '
        + 'id and payload are deliberately never returned here.',
    ),
    lifecycleMarkerCount: z.number().int().min(0).max(200).default(0).describe(
        'Number of lifecycle markers matched before the tool-result byte budget was applied.',
    ),
    contract: z.object({
        memoryDefinitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        jsonSchema: z.record(z.string(), z.json()),
        omittedEntities: z.array(z.string()).optional().describe(
            'Entity kinds left out of jsonSchema to keep this result within its byte '
            + 'budget. Recall again with entities set to the one you need.',
        ),
        evidenceSources: z.array(z.object({
            ref: MemoryEvidenceRefSchema,
            kind: z.string(),
            role: z.string().optional(),
            observedAt: z.string().optional(),
            messageId: z.string().optional(),
            runId: z.string().optional(),
        }).strict()).max(65).optional(),
    }).strict().optional(),
    contextJson: z.string().describe(
        'Compact, non-authoritative text digest of the hits and relations above, '
        + 'using the same payload-field projection and clamped to '
        + 'memory.recall.contextMaxBytes. Not JSON.',
    ),
    contextReferences: z.array(MemoryDeliveryReferenceSchema).max(800).default([]).describe(
        'References belonging only to hit, relation endpoint and lifecycle warning blocks retained in contextJson.',
    ),
    hitCount: z.number().int().min(0).max(200),
    omitted: z.object({
        hits: z.number().int().nonnegative(),
        relations: z.number().int().nonnegative(),
        contract: z.boolean(),
        lifecycleMarkers: z.number().int().nonnegative().optional(),
    }).strict().optional().describe(
        'Parts removed after ranking to keep the complete tool response inside its byte budget.',
    ),
}).strict();

export const MEMORY_RECALL_TOOL_METADATA = Object.freeze({
    name: 'memory_recall',
    description:
        'Recall typed team memory by natural-language query, or by anchoring '
        + 'on one known entry. Optionally includes direct readable relations and the exact '
        + 'active write contract. Payload-free lifecycle markers warn when matched knowledge '
        + 'is contradicted, superseded or retracted, even if the related entity is not readable.',
    input: MemoryRecallInputSchema,
    inputContractId: MEMORY_RECALL_TOOL_INPUT_CONTRACT_ID,
    output: MemoryRecallOutputSchema,
    outputContractId: MEMORY_RECALL_TOOL_OUTPUT_CONTRACT_ID,
    effect: 'read',
    idempotent: true,
    surfaces: Object.freeze(['agent', 'workflow'] as const),
    integrationIds: [],
    redaction: {input: ['query', 'anchor', 'filter']},
    annotations: Object.freeze({readOnlyHint: true}),
    visibility: Object.freeze({requiresUserContext: true}),
} satisfies ToolMetadata<
    z.infer<typeof MemoryRecallInputSchema>,
    z.infer<typeof MemoryRecallOutputSchema>
>);

export const MemoryRememberInputSchema = z.object({
    candidates: z.array(CandidateInput)
        .min(1)
        .max(DEFAULT_MEMORY_CANDIDATE_MAX_COUNT)
        .describe('Typed entries and relations to apply atomically.'),
    preconditions: MemoryRememberPreconditionsSchema.optional().describe(
        'Optional expected entries for natural-key candidates. A mismatch writes nothing and returns conflict; '
        + 'recall again before retrying with a new invocation.',
    ),
    intent: EntryIntentInput.optional().describe(
        'What you claim about every entry in this batch: how much it matters, how '
        + 'sure you are, and when it was observed.',
    ),
}).strict();

export const MemoryRememberOutputSchema = z.object({
    historyStatus: z.enum(['available', 'unavailable']).optional().describe('Whether replay returns the encrypted original committed result; unavailable never substitutes current data.'),
    memoryDefinitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    entries: z.array(MemorySaveResultSchema).max(DEFAULT_MEMORY_CANDIDATE_MAX_COUNT),
    relations: z.array(MemoryEdgeSchema).max(DEFAULT_MEMORY_CANDIDATE_MAX_COUNT * 32),
    conflict: MemoryRememberConflictSchema.optional().describe('Present only when an expected entry changed and the batch was not applied.'),
}).strict().refine((result) => result.conflict === undefined || (result.entries.length === 0 && result.relations.length === 0),
    'A remember conflict cannot report applied entries or relations.');

export const MemoryConfirmInputSchema = z.object({
    entity: z.enum(MEMORY_REVIEW_CONFIRMABLE_ENTITIES).describe(
        'Kind copied from the exact /memory confirm command.',
    ),
    id: NodeIdInput.describe('Entry id copied from the exact /memory confirm command.'),
    expectedVersion: z.number().int().positive().describe(
        'Entry version copied from the exact /memory confirm command.',
    ),
}).strict();

export const MemoryConfirmOutputSchema = z.object({
    confirmed: z.literal(true),
    entry: MemoryNodeSchema,
    actor: MemoryNodeRefSchema,
    evidence: MemoryNodeRefSchema,
}).strict();

export const MEMORY_REMEMBER_TOOL_METADATA = Object.freeze({
    name: 'memory_remember',
    description:
        'Atomically remember a small batch of typed entries and relations. '
        + 'Every entry belongs to the caller canonical team.',
    input: MemoryRememberInputSchema,
    inputContractId: MEMORY_REMEMBER_TOOL_INPUT_CONTRACT_ID,
    output: MemoryRememberOutputSchema,
    outputContractId: MEMORY_REMEMBER_TOOL_OUTPUT_CONTRACT_ID,
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'none',
    surfaces: Object.freeze(['agent', 'workflow'] as const),
    integrationIds: [],
    redaction: {input: ['candidates']},
    annotations: Object.freeze({readOnlyHint: false}),
    visibility: Object.freeze({requiresUserContext: true}),
} satisfies ToolMetadata<
    z.infer<typeof MemoryRememberInputSchema>,
    z.infer<typeof MemoryRememberOutputSchema>
>);

const CorrectRelationInput = CandidateRelationInput.extend({
    target: NodeRefInput,
}).strict();

export const MemoryCorrectInputSchema = z.object({
    entity: EntityNameInput.describe('Entity kind of the memory entry to correct.'),
    id: NodeIdInput.describe('Exact identifier returned by memory_recall.'),
    expectedVersion: z.number().int().positive().describe(
        'Version returned by the anchored recall. The correction fails if the entry changed since.',
    ),
    data: z.record(z.string(), z.json()).describe(
        'Properties to merge. Omitted properties keep their current value.',
    ),
    subject: CandidateSubjectInput.optional().describe(
        'Correct the concrete subject of a claim using existing memory references. Creates a revision and preserves the correction history.',
    ),
    evidenceRefs: z.array(MemoryEvidenceRefSchema).max(32).optional().describe(
        'Runtime-provided source handles supporting this corrected content.',
    ),
    relations: z.array(CorrectRelationInput).max(32).default([]).describe(
        'Optional relations to create atomically with the correction.',
    ),
    intent: EntryIntentInput.optional().describe(
        'Restate what you claim about the entry. Omitted fields keep their value.',
    ),
    reason: z.enum(['changed', 'wrong']).describe(
        'For a claim or another immutable assertion revision, use changed when the old '
        + 'statement was true until a new value replaced it, or wrong when it was never true. '
        + 'Metadata of a natural-key object is updated in place while its identity is unchanged.',
    ),
}).strict();

export const MemoryCorrectOutputSchema = z.object({
    memoryDefinitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    entry: MemoryNodeSchema,
    relations: z.array(MemoryEdgeSchema).max(32),
    superseded: MemoryNodeRefSchema.optional(),
    retracted: MemoryNodeRefSchema.optional(),
}).strict();

export const MemoryForgetInputSchema = z.object({
    entity: EntityNameInput.describe('Entity kind of the memory entry to forget.'),
    id: NodeIdInput.describe('Exact identifier returned by memory_recall.'),
    mode: z.enum(MEMORY_FORGET_MODES).default('invalidate').describe(
        'invalidate: the entry stops being true from now on and disappears from every '
        + 'recall, while the record that it was once believed survives; automatic writers '
        + 'may not recreate it. '
        + 'erase: the active graph row, indexes and edges are hard-deleted; the '
        + 'contentless no-resurrection fence remains, so replay and automatic formation '
        + 'cannot recreate it. An explicit restatement may create a new record and close '
        + 'that fence. Recorded history and backups are not purged by this tool; never '
        + 'promise global or permanent erasure.',
    ),
    reason: z.string().trim().min(1).max(2_000).optional().describe(
        'Why the entry stopped being true. Recorded on the invalidated entry.',
    ),
}).strict();

export const MemoryForgetOutputSchema = z.object({
    entity: EntityNameInput,
    id: NodeIdInput,
    forgotten: z.literal(true),
    mode: z.enum(MEMORY_FORGET_MODES),
    validTo: z.string().nullable(),
}).strict();

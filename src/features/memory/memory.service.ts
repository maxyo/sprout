import {Inject, Injectable, Logger, Optional} from '@nestjs/common';
import {asRecordedInstant, isConstraintError} from '@nicia-ai/typegraph';
import {createHmac} from 'node:crypto';
import {z} from 'zod';
import type {SproutEntityMemoryGuidance, SproutEntityContextSubject} from '@sprout/sdk';
import {administratorMemoryContext, isExplicitMemorySourceKind} from './memory-administrator-context';
import {AgentConfigService} from '../agent-configs/agent-config.service';
import {
    AppConfig,
    DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS,
} from '../../platform/config/app.config';
import {stableSha256} from '../workflows/engine/common';
import {rebindMemoryCandidateTargets, retainResolvedMemorySubjects} from './memory-candidate-dependencies';
import {memoryEvidenceContentDigest, memoryEvidenceStatus, type MemoryEvidenceStatus} from './memory-evidence-content';
import type {McpToolContext} from '../mcp/contracts/mcp-tool.types';
import {
    MemoryAccessDeniedError,
    MemoryEntryIntentSchema,
    MemoryHistoryUnavailableError,
    MemoryObservedAtSchema,
    MemoryRequestError,
    type MemoryEntryIntent,
    type MemoryForgetMode,
    type MemoryLifecycleMarker,
    type MemorySaveResult,
    type MemoryEdge,
    type MemoryNode,
    type MemoryNodeRef,
    type MemorySearchHit,
    type MemorySourceKind,
} from './memory.contracts';
import type {MemoryEntityDefinition, MemoryRelationDefinition} from './memory-graph-schema';
import {
    embeddingDigestProperty,
    MEMORY_CONFIDENCE_PROPERTY,
    MEMORY_CLAIM_ATTRIBUTE_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_CLAIM_TITLE_PROPERTY,
    MEMORY_CONTENT_UPDATED_AT_PROPERTY,
    MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY,
    MEMORY_FORMATION_OPERATION_ID_PROPERTY,
    MEMORY_IMPORTANCE_PROPERTY,
    MEMORY_INVALIDATED_REASON_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_RETRACTED_PROPERTY,
    MEMORY_RETRACTION_REASON_PROPERTY,
    MEMORY_REVIEW_STATE_PROPERTY,
    MEMORY_SCALAR_UNIT_PROPERTY,
    MEMORY_SCALAR_VALUE_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_SUPERSEDED_BY_PROPERTY,
    MEMORY_TRUST_TIER_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
} from './memory-graph-schema';
import {MemoryEmbeddingService} from './embedding/memory-embedding.service';
import {MemoryHistoryService} from './history/memory-history.service';
import {MemoryRememberOutputSchema} from './memory-tool-contracts';
import {currentMemoryHistoryContext} from './history/memory-history.contracts';
import type {EmbeddingRequestOptions} from './embedding/embedding-provider';
import type {EmbeddingUsageAttribution} from '../../platform/persistence/embedding-usage';
import {memoryEmbeddingText} from './embedding/memory-embedding-text';
import {
    toMemoryEdge,
    toMemoryNode,
    toNodeProps,
    toPayload,
    toRelationProps,
} from './memory-node-mapping';
import {
    requireEntity,
    resolveFilter,
    resolveLimit,
    resolveSearchEntities,
    allowedEntities,
    allowedRelations,
    type MemoryFilteredRequest,
} from './retrieval/memory-read-policy';
import {MemoryExpansionService} from './retrieval/memory-expansion.service';
import {MemoryRetrievalService} from './retrieval/memory-retrieval.service';
import {MemoryUserContextService} from './retrieval/memory-user-context.service';
import {
    isActiveForModelFacingMemory,
    isMemoryReviewActiveForModel,
    isMemoryReviewProposed,
    isMemoryPreparationLaneCandidate,
    memoryPreparationLanePredicate,
    modelFacingMemoryReviewPredicate,
    type MemoryPreparationSearchLane,
} from './retrieval/memory-preparation-lanes';
import {
    projectMemoryPreviewHits,
    type MemoryPreviewDetail,
} from './retrieval/memory-preview';
import {MemoryStandingContextService} from './retrieval/memory-standing-context.service';
import {
    rankMemoryAsOfCandidates,
    type MemoryAsOfCandidate,
} from './retrieval/memory-asof-scan';
import {
    MemoryAccessStampService,
    type MemoryAccessStampToken,
} from './memory-access-stamp.service';
import {MemoryGraphService} from './memory-graph.service';
import {isLiveMemoryRelationAssertion} from './memory-relation-validity';
import {memoryPayloadContentDigest} from './retention/memory-retention-similarity';
import {DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE} from './memory-tuning-defaults';
import type {MemoryGraphDefinitions} from './memory-entity-registry.service';
import {
    isMemoryContentSafe,
    isMemoryModelVisibleEntrySafe,
} from './memory-privacy';
import {
    compileMemoryCandidateContract,
    computeMemoryDefinitionDigest,
    selectContractEntities,
    MEMORY_CONTRACT_BYTE_SHARE,
    type CompiledMemoryCandidateContract,
} from './memory-candidate-compiler';
import type {
    MemoryCandidate,
    MemoryCandidateBatch,
    MemoryClaimSubject,
    MemoryCandidateRelation,
    MemoryCandidateTarget,
} from './memory-candidate';
import {
    clampValidTo,
    isCurrentKnowledge,
    currentKnowledgePredicate,
    currentReadableKnowledgePredicate,
    isCurrentReadableKnowledge,
    type MemoryFilter,
} from './memory-dimensions';
import {
    assertMemoryForgettable,
    assertMemoryReadable,
    assertMemoryWritable,
    isMemoryReadable,
} from './memory-access';
import {resolveMemoryAccessPolicy, type MemoryAccessPolicy} from './memory-policy';
import type {
    MemoryNodeAccessor,
    MemoryNodeCollection,
    MemoryEdgeCollection,
    MemoryPredicate,
    MemoryStore,
    MemoryStoreCollections,
    MemoryStoreEdge,
    MemoryStoreNode,
    MemoryStoreRecordedView,
    MemoryStoreTransaction,
    MemoryStoreView,
} from './memory-store.types';
import {
    memoryFormationEntryStateDigest,
    memoryFormationOperationId,
} from './formation/memory-formation-publication';
import {
    authorIdentifierTokens,
    evidenceHandlePlatforms,
    exactPersonIdentifiersMatch,
    personPayloadIdentifierTokens,
    resolveTrustedPersonLink,
    type TrustedPersonLink,
} from './formation/memory-person-identity';
import {
    MEMORY_FORMATION_JOURNAL_KIND,
    MemoryFormationJournalReceiptSchema,
    memoryFormationJournalId,
    type MemoryFormationJournalReceipt,
} from './formation/memory-formation-journal';
import {
    MEMORY_REMEMBER_JOURNAL_KIND,
    MemoryRememberJournalReceiptSchema,
    memoryRememberJournalId,
    type MemoryRememberJournalReceipt,
} from './memory-remember-journal';
import {
    assertRememberPrecondition,
    MemoryRememberConflictError,
    validateRememberPreconditions,
    type MemoryRememberConflict,
    type MemoryRememberPrecondition,
} from './memory-remember-precondition';
import {
    EMPTY_MEMORY_EVIDENCE_REGISTRY,
    MemoryEvidenceRegistrySchema,
    type MemoryEvidenceRegistry,
    type MemoryEvidenceRegistryEntry,
    type MemoryExternalEvidence,
    type MemoryReviewConfirmationDirective,
    type MemoryReviewConfirmationEvidence,
} from '../../shared/contracts/memory-evidence';
import {
    canonicalClaimSlotDigest,
    canonicalClaimSubjectDigest,
    canonicalPersonKey,
    canonicalTeamKey,
    isCanonicalPersonKey,
    isCanonicalTeamKey,
    normalizeClaimAttribute,
    renderClaimTitle,
} from './memory-canonical-keys';
import {
    MEMORY_TOMBSTONE_KIND,
    MemoryTombstoneSchema,
} from './memory-tombstone';
import {
    MemoryNormalizedScalarSchema,
    memoryNormalizedScalarsEqual,
    resolveMemoryClaimScalar,
    type MemoryNormalizedScalar,
} from './memory-scalar';
import {
    isAutomaticFormationReviewPending,
    isAutomaticFormationReviewProtected,
    requiresAutomaticFormationConfirmation,
} from './memory-review';

export type MemoryEntityDescription = Readonly<{
    entity: string;
    description: string;
    package: string;
    searchable: readonly string[];
    identity: readonly string[];
    schema: unknown;
}>;

export type MemoryRelationDescription = Readonly<{
    relation: string;
    description: string;
    package: string;
    from: readonly string[];
    to: readonly string[];
}>;

export type MemoryAccess = Readonly<{
    read: boolean;
    write: boolean;
    forget: boolean;
}>;

export type MemoryCatalog = Readonly<{
    entities: readonly MemoryEntityDescription[];
    relations: readonly MemoryRelationDescription[];
    access: MemoryAccess;
}>;

export type AvailableMemoryEntity = Readonly<{
    entity: string;
    description: string;
    payloadFields: readonly string[];
    memoryGuidance?: SproutEntityMemoryGuidance;
    contextSubject?: SproutEntityContextSubject;
}>;

type MemorySaveRequest = Readonly<{
    entity: string;
    data: Readonly<Record<string, unknown>>;
    id?: string;
}>;

type MemoryUpdateRequest = Readonly<{
    entity: string;
    id: string;
    data: Readonly<Record<string, unknown>>;
}>;

export type MemorySearchRequest = Readonly<{
    query?: string;
    entities?: readonly string[];
    filter?: MemoryFilter;
    limit?: number;
}>;

export type MemoryPromptContextSearchRequest = MemorySearchRequest & Readonly<{
    query: string;
    lane?: MemoryPreparationSearchLane;
    detail?: MemoryPreviewDetail;
    fallback?: 'user';
}>;

export type MemoryStandingPromptContextRequest = Readonly<{
    entities?: readonly string[];
    limit?: number;
    detail?: MemoryPreviewDetail;
    activeProjects?: readonly MemoryNodeRef[];
    activeSubjects?: readonly MemoryNodeRef[];
}>;

/**
 * Enumeration of what the caller can see, with no query at all.
 *
 * "What do you remember about me" is a product question, and until this existed
 * the only way to answer it was to guess a fulltext query and hope. It applies
 * the same policy and result cap as `search`. Default reads use its current-knowledge
 * predicate; internal callers may explicitly request persisted temporal evidence.
 */
export type MemoryListRequest = Readonly<{
    entities?: readonly string[];
    filter?: MemoryFilter;
    limit?: number;
    /** Internal persisted evidence read; includes ended entries, not retractions or tombstones. */
    temporalMode?: 'current' | 'includeEnded';
    /** Enumerate facts valid in the world at this instant. */
    validAt?: string;
    /** Enumerate what the graph had recorded at this opaque commit checkpoint. */
    asOf?: string;
}>;

export type MemoryForgetRequest = Readonly<{
    entity: string;
    id: string;
    /**
     * `invalidate` (the default) closes the entry's validity window; `erase`
     * hard-deletes the row.
     */
    mode?: MemoryForgetMode;
    /** Recorded on the invalidated entry as `sproutInvalidatedReason`. */
    reason?: string;
}>;

export type MemoryForgetResult = Readonly<{
    entity: string;
    id: string;
    forgotten: true;
    mode: MemoryForgetMode;
    /** The instant the entry stopped being true. `null` after an erase. */
    validTo: string | null;
}>;

type MemoryLinkRequest = Readonly<{
    relation: string;
    from: MemoryNodeRef;
    to: MemoryNodeRef;
    data?: Readonly<Record<string, unknown>>;
}>;

export type MemoryNeighborsRequest = Readonly<{
    entity: string;
    id: string;
    relations?: readonly string[];
    direction?: 'out' | 'in' | 'both';
    limit?: number;
}>;

export type MemoryNeighbor = Readonly<{
    relation: string;
    direction: 'out' | 'in';
    node: MemoryNode;
    evidenceStatus?: MemoryEvidenceStatus;
    data?: Readonly<Record<string, unknown>>;
}>;

export type MemoryRecallRequest = MemorySearchRequest & Readonly<{
    /**
     * Recall the neighbourhood of one known entry instead of searching. Exactly
     * one of `anchor` and `query` may be given.
     */
    anchor?: MemoryNodeRef;
    includeRelations?: boolean;
    includeContract?: boolean;
    /** Recall facts whose valid-time window contains this ISO instant. */
    validAt?: string;
    /** Recall what memory held at an opaque recorded-time commit checkpoint. */
    asOf?: string;
}>;

export type MemoryRecallRelation = Readonly<{
    source: MemoryNodeRef;
    relation: string;
    direction: 'out' | 'in';
    node: MemoryNode;
}>;

export type MemoryRecallResult = Readonly<{
    hits: readonly MemorySearchHit[];
    lifecycleMarkers: readonly MemoryLifecycleMarker[];
    relations?: readonly MemoryRecallRelation[];
    contract?: Readonly<{
        memoryDefinitionDigest: string;
        jsonSchema: Readonly<Record<string, unknown>>;
        omittedEntities?: readonly string[];
        evidenceSources?: readonly Readonly<{ref: string; kind: string; role?: string; observedAt?: string; messageId?: string; runId?: string}>[];
    }>;
}>;

type MemoryRecallHitSelection = Readonly<{
    hits: readonly MemorySearchHit[];
    lifecycleMarkers: readonly MemoryLifecycleMarker[];
}>;

export type MemoryRememberRequest = MemoryCandidateBatch & Readonly<{
    /** What the writer claims about the whole batch. See `MemoryEntryIntentSchema`. */
    intent?: MemoryEntryIntent;
    preconditions?: readonly MemoryRememberPrecondition[];
}>;

export type MemoryRememberResult = Readonly<{
    historyStatus?: 'available' | 'unavailable';
    memoryDefinitionDigest: string;
    entries: readonly MemorySaveResult[];
    relations: readonly MemoryEdge[];
    conflict?: MemoryRememberConflict;
}>;

export type MemoryConfirmRequest = MemoryReviewConfirmationDirective;

export type MemoryConfirmResult = Readonly<{
    confirmed: true;
    entry: MemoryNode;
    actor: MemoryNodeRef;
    evidence: MemoryNodeRef;
}>;

export type MemoryPendingReviewConfirmation = Readonly<{
    entity: MemoryReviewConfirmationDirective['entity'];
    id: string;
    expectedVersion: number;
}>;

export type MemoryCorrectRelation = Omit<MemoryCandidateRelation, 'target'> & Readonly<{
    target: MemoryNodeRef;
}>;

export type MemoryCorrectRequest = Readonly<{
    entity: string;
    id: string;
    expectedVersion: number;
    data: Readonly<Record<string, unknown>>;
    subject?: MemoryClaimSubject;
    evidenceRefs?: readonly string[];
    relations?: readonly MemoryCorrectRelation[];
    intent?: MemoryEntryIntent;
    /** Lifecycle meaning when the correction creates a separate assertion revision. */
    reason: 'changed' | 'wrong';
}>;

export type MemoryCorrectResult = Readonly<{
    memoryDefinitionDigest: string;
    entry: MemoryNode;
    relations: readonly MemoryEdge[];
    /** The retired entry, present only for a separate superseding assertion revision. */
    superseded?: MemoryNodeRef;
    /** The withdrawn entry, present only for a separate retracted assertion revision. */
    retracted?: MemoryNodeRef;
}>;

/** One embedded payload, carried from before a transaction into it. */
type PreparedEmbedding = Readonly<{
    text: string;
    vector: readonly number[];
    digest: string;
}>;

type MemoryRememberWriteOptions = Readonly<{
    maxImportance?: number;
    prepareEmbeddings?: boolean;
    naturalKeySourceKind?: MemorySourceKind;
    sourceKind?: MemorySourceKind;
    sourceReferences?: boolean;
}>;

type AppliedMemoryCandidate = Readonly<{
    entity: MemoryEntityDefinition;
    node: MemoryStoreNode;
    result: MemorySaveResult;
    createdForCandidate: boolean;
    replayed?: boolean;
    suppressRelations?: boolean;
    suppressed?: boolean;
    retiredReplay?: boolean;
    scalarBase?: MemoryNormalizedScalar;
    scalarTargetSlotDigest?: string | null;
    priorSubjectDigest?: string;
    preservedClaimSlotDigest?: string;
}>;

type MemoryClaimWriteAuthority =
    | 'ordinary'
    | 'formation'
    | 'memory_correct'
    | 'review_confirmation';

type EvidenceMaterialization = Readonly<{
    candidates: readonly MemoryCandidate[];
    applied: ReadonlyMap<string, AppliedMemoryCandidate>;
}>;

export type MemoryFormationSnapshot = Readonly<{
    entry: MemoryNode;
    revision: number;
    candidateRefs?: readonly string[];
    sameSlotCandidateRefs?: readonly string[];
    claimSlotDigest?: string | null;
}>;

export type MemoryFormationRecallRequest = Readonly<{
    claims: readonly MemoryCandidate[];
    evidenceRegistry?: MemoryEvidenceRegistry;
    /** Entity boundary from the source agent's formation contract. */
    entities?: readonly string[];
    limit: number;
}>;

export type MemoryFormationTombstoneRequest = Readonly<{
    claims: readonly MemoryCandidate[];
    evidenceRegistry?: MemoryEvidenceRegistry;
}>;

type ResolvedFormationSubject = Readonly<{
    digest: string;
    refs: readonly MemoryNodeRef[];
}>;

type FormationReadAccess = Readonly<{
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
    store: MemoryStore;
    vectorEnabled: boolean;
}>;

type FormationSubjectAccess = Readonly<{
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    store: Pick<MemoryStoreTransaction, 'nodes'>;
}>;

const WORKFLOW_MEMORY_READ_POLICY: MemoryAccessPolicy = Object.freeze({
    read: true,
    write: false,
    forget: false,
    maxImportance: 1,
    entities: null,
});

const WORKFLOW_MEMORY_WRITE_POLICY: MemoryAccessPolicy = Object.freeze({
    read: true,
    write: true,
    forget: false,
    maxImportance: 1,
    entities: null,
});

/**
 * The policy automatic formation publishes under.
 *
 * Stated here rather than looked up because `memory-curator` has no
 * `agents/*.yaml` entry to look up — it is defined in code — and
 * `resolveMemoryAccessPolicy(undefined)` denies everything. Retraction is
 * granted because an `INVALIDATE` decision needs it; what keeps that safe is
 * not the access flag but the `formation_auto` test every write and every
 * retraction on this path passes through.
 */
const FORMATION_MEMORY_POLICY: MemoryAccessPolicy = Object.freeze({
    read: true,
    write: true,
    forget: true,
    maxImportance: 1,
    entities: null,
});

/**
 * How many rows one enumeration may read in total, across every kind it visits. Ordering is
 * done here rather than by the store (see `enumerate`), so this is what bounds the work a
 * single `list` or reconciliation comparison can do on a large graph.
 */
const MEMORY_ENUMERATION_SCAN_CAP = 500;
const MEMORY_IDENTITY_CANONICALIZATION_BATCH_SIZE = 64;
const MEMORY_ENUMERATION_PAGE_SIZE = 50;
const MEMORY_LIFECYCLE_EDGE_SCAN_PER_ENTRY = 16;
const MEMORY_FORMATION_SUBJECT_EDGE_SCAN_CAP = 500;
const MEMORY_FORMATION_SUBJECT_EDGE_PAGE_SIZE = 50;

/**
 * Publication limits, larger than the interactive contract's five candidates.
 *
 * A formation batch is a whole conversation's worth of claims, and everything in it has already been
 * filtered, reconciled and clamped. The interactive default exists to keep one
 * agent turn modest; it is the wrong ceiling here, and reusing it would silently
 * reject the batch the curator worked to produce.
 */
const FORMATION_PUBLISH_MAX_CANDIDATES = 32;
const FORMATION_PUBLISH_MAX_BYTES = 128 * 1_024;
const FORMATION_SINGLE_AUTHOR_CONFIDENCE = 0.6;
const FORMATION_AUTHOR_CONFIDENCE_STEP = 0.1;
const FORMATION_MAX_AUTHOR_CONFIDENCE = 0.9;

export type MemoryFormationProvenance = Readonly<{
    /** Also the idempotency key, so a retried publication converges. */
    jobId: string;
    /** Ceiling on the stated importance of everything in this publication. */
    maxImportance: number;
    /** Definition digest authorized before the durable plan was staged. */
    memoryDefinitionDigest: string;
    /** Immutable operation identity staged before current-schema validation. */
    operationId?: string;
}>;

export type MemoryFormationPublishRequest = Readonly<{
    candidates: readonly MemoryCandidate[];
    /** Candidate ref to the existing entry whose lifecycle the candidate changes. */
    targets?: Readonly<Record<string, MemoryFormationMutation>>;
    /** NOOP candidate ref to an equivalent automatic entry that receives evidence only. */
    evidenceTargets?: Readonly<Record<string, MemoryFormationExpectedNode>>;
    slotSources?: Readonly<Record<string, MemoryFormationExpectedNode>>;
    invalidate?: readonly MemoryFormationMutation[];
    intent?: MemoryEntryIntent;
    candidateIntents?: Readonly<Record<string, MemoryEntryIntent>>;
    /** Stable valid-time boundary used when a durable publication is replayed. */
    invalidatedAt?: string;
    evidenceRegistry?: MemoryEvidenceRegistry;
}>; 

export type MemoryFormationExpectedNode = Readonly<MemoryNodeRef & {
    expectedVersion: number;
    expectedStateDigest: string;
}>;

export type MemoryFormationMutation = Readonly<MemoryFormationExpectedNode & {
    reason: 'changed' | 'wrong';
    explanation?: string;
}>;

export type MemoryFormationPublishResult = Readonly<{
    memoryDefinitionDigest: string;
    entries: readonly MemorySaveResult[];
    relations: readonly MemoryEdge[];
    invalidated: readonly MemoryNodeRef[];
    receipt: MemoryFormationJournalReceipt;
    /**
     * Writes refused because they would have landed on an entry automatic
     * formation may not touch. Never an error: a natural-key or targeted
     * collision with foreign knowledge is a normal publication outcome.
     */
    blocked: readonly MemoryNodeRef[];
}>;

type MemoryTestSeedWriter = Readonly<{
    save(request: MemorySaveRequest, context: McpToolContext): Promise<MemorySaveResult>;
    update(request: MemoryUpdateRequest, context: McpToolContext): Promise<MemoryNode>;
    link(request: MemoryLinkRequest, context: McpToolContext): Promise<MemoryEdge>;
}>;

type MemoryTestSeedRegistrar = (writer: MemoryTestSeedWriter) => void;

const MEMORY_TEST_SEED_REGISTRAR = Symbol('MEMORY_TEST_SEED_REGISTRAR');

@Injectable()
export class MemoryService {
    private readonly logger = new Logger(MemoryService.name);

    constructor(
        private readonly graph: MemoryGraphService,
        private readonly config: AppConfig,
        private readonly agents: AgentConfigService,
        private readonly retrieval: MemoryRetrievalService,
        private readonly expansion: MemoryExpansionService,
        private readonly userContext: MemoryUserContextService,
        private readonly standingContext: MemoryStandingContextService,
        private readonly embeddings: MemoryEmbeddingService,
        private readonly accessStamps: MemoryAccessStampService,
        @Optional() @Inject(MEMORY_TEST_SEED_REGISTRAR)
        testSeedRegistrar?: MemoryTestSeedRegistrar,
        @Optional() private readonly history?: MemoryHistoryService,
    ) {
        testSeedRegistrar?.(Object.freeze({
            save: this.#seedEntryForTest.bind(this),
            update: this.#updateEntryForTest.bind(this),
            link: this.#linkEntriesForTest.bind(this),
        }));
    }

    /**
     * Memory access is decided per calling agent, declared as the optional
     * `memory` block in `agents/*.yaml`. Enforcement lives here rather than in
     * the tools so that every future caller inherits it.
     */
    private policyFor(context: McpToolContext): MemoryAccessPolicy {
        if (administratorMemoryContext(context) !== undefined) {
            return {read: true, write: true, forget: true, maxImportance: 1, entities: null};
        }
        const agentName = context.origin?.kind === 'agent'
            ? context.origin.agentName
            : context.agentName;
        return resolveMemoryAccessPolicy(
            agentName === undefined ? undefined : this.agents.byName(agentName)?.memory,
        );
    }

    private async teamGraph(context: McpToolContext): Promise<Readonly<{
        activationDigest: string;
        activeDefinitions: MemoryGraphDefinitions;
        policy: MemoryAccessPolicy;
        entities: ReadonlyMap<string, MemoryEntityDefinition>;
        relations: ReadonlyMap<string, MemoryRelationDefinition>;
        store: Awaited<ReturnType<MemoryGraphService['requireForTeam']>>['store'];
        vectorEnabled: boolean;
    }>> {
        return this.teamGraphWithPolicy(context, this.policyFor(context));
    }

    private async teamGraphWithPolicy(
        context: McpToolContext,
        policy: MemoryAccessPolicy,
    ): Promise<Readonly<{
        teamId: string;
        activationDigest: string;
        activeDefinitions: MemoryGraphDefinitions;
        policy: MemoryAccessPolicy;
        entities: ReadonlyMap<string, MemoryEntityDefinition>;
        relations: ReadonlyMap<string, MemoryRelationDefinition>;
        store: Awaited<ReturnType<MemoryGraphService['requireForTeam']>>['store'];
        /** False when sqlite-vec is off or absent: no vector leg is possible. */
        vectorEnabled: boolean;
        /** Whether this graph records commit history for recorded-time reconstruction. */
        historyEnabled: boolean;
    }>> {
        const teamId = context.teamId?.trim();
        if (!teamId) {
            throw new MemoryAccessDeniedError('Long-term memory requires a canonical team context.');
        }
        const active = await this.graph.requireForTeam(teamId);
        const entities = allowedEntities(active.definitions.entities, policy);
        return {
            teamId,
            activationDigest: active.activationDigest,
            activeDefinitions: active.definitions,
            policy,
            entities,
            relations: allowedRelations(active.definitions.relations, entities),
            store: this.history?.instrumentStore(active.store, active.definitions, context) ?? active.store,
            vectorEnabled: active.vectorEnabled,
            historyEnabled: active.historyEnabled,
        };
    }

    async describe(context: McpToolContext): Promise<MemoryCatalog> {
        context.signal?.throwIfAborted();
        const {policy, entities, relations} = await this.teamGraph(context);
        assertMemoryReadable(context, policy);
        context.signal?.throwIfAborted();
        return Object.freeze({
            entities: [...entities.values()].map((entity) => Object.freeze({
                entity: entity.name,
                description: entity.description,
                package: entity.packageName,
                searchable: entity.searchable,
                identity: entity.identity,
                schema: z.toJSONSchema(entity.payloadSchema, {
                    target: 'draft-2020-12',
                    io: 'input',
                    cycles: 'ref',
                    reused: 'inline',
                }),
            })),
            relations: [...relations.values()].map((relation) => Object.freeze({
                relation: relation.name,
                description: relation.description,
                package: relation.packageName,
                from: relation.from,
                to: relation.to,
            })),
            access: {
                read: policy.read,
                write: policy.write,
                forget: policy.forget,
            },
        });
    }

    async listAvailableEntities(
        context: McpToolContext,
    ): Promise<readonly AvailableMemoryEntity[]> {
        context.signal?.throwIfAborted();
        const {policy, entities} = await this.teamGraph(context);
        assertMemoryReadable(context, policy);
        context.signal?.throwIfAborted();
        return Object.freeze(
            [...entities.values()]
                .map((entity) => Object.freeze({
                    entity: entity.name,
                    description: entity.description,
                    payloadFields: Object.freeze(Object.keys(entity.payloadSchema.shape)),
                    ...(entity.descriptor.memoryGuidance === undefined ? {} : {memoryGuidance: entity.descriptor.memoryGuidance}),
                    ...(entity.descriptor.contextSubject === undefined ? {} : {contextSubject: entity.descriptor.contextSubject}),
                }))
                .sort((left, right) => left.entity.localeCompare(right.entity)),
        );
    }

    async searchForSubjectContext(
        request: MemorySearchRequest,
        context: McpToolContext,
    ): Promise<readonly MemorySearchHit[]> {
        const access = await this.teamGraph(context);
        const allowed = [...access.entities.values()].filter((entity) =>
            entity.descriptor.contextSubject !== undefined
            && (request.entities === undefined || request.entities.includes(entity.name)));
        if (allowed.length === 0) return Object.freeze([]);
        const hits = await this.searchWithPolicy({...request, entities: allowed.map((entity) => entity.name)},
            context, access.policy, {modelVisibleOnly: true});
        return Object.freeze(hits.map((hit) => {
            const fields = access.entities.get(hit.entity)?.descriptor.contextSubject?.fields ?? [];
            return {...hit, data: Object.fromEntries(fields.filter((field) => Object.prototype.hasOwnProperty.call(hit.data, field))
                .map((field) => [field, hit.data[field]]))};
        }));
    }

    async recall(
        request: MemoryRecallRequest,
        context: McpToolContext,
    ): Promise<MemoryRecallResult> {
        return this.recallWithPolicy(request, context, this.policyFor(context));
    }

    async recallForWorkflow(
        request: MemoryRecallRequest,
        context: McpToolContext,
    ): Promise<MemoryRecallResult> {
        return this.recallWithPolicy(request, context, WORKFLOW_MEMORY_READ_POLICY);
    }

    /** Query-driven, model-safe preview for automatic per-turn preparation. */
    async searchForPromptContext(
        request: MemoryPromptContextSearchRequest,
        context: McpToolContext,
        options: Readonly<{signal?: AbortSignal}> = {},
    ): Promise<readonly MemorySearchHit[]> {
        const policy = this.policyFor(context);
        const lane = request.lane ?? 'topical';
        const hits = await this.searchWithPolicy(
            request,
            context,
            policy,
            {
                allowQueryEmbedding: isMemoryContentSafe(request.query),
                modelVisibleOnly: true,
                narrowWhere: memoryPreparationLanePredicate(lane),
                accept: (entity, node) => entity.preview !== null
                    && isMemoryPreparationLaneCandidate(lane, entity, node),
                signal: options.signal,
            },
        );
        const mergedHits = (request.lane ?? 'topical') !== 'topical' || request.fallback !== 'user'
            ? hits
            : await this.mergeUserPromptContextFallback(
                request,
                context,
                policy,
                hits,
                options.signal,
            );
        const access = await this.teamGraphWithPolicy(context, policy);
        return projectMemoryPreviewHits(mergedHits, access.entities, request.detail ?? 'title');
    }

    private async mergeUserPromptContextFallback(
        request: MemoryPromptContextSearchRequest,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        hits: readonly MemorySearchHit[],
        signal?: AbortSignal,
    ): Promise<readonly MemorySearchHit[]> {
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        signal?.throwIfAborted();
        const userId = context.userId?.trim();
        const personalized = userId === undefined || userId.length === 0
            ? Object.freeze([])
            : (await this.userPromptContextFallback(request, context, policy, userId, signal))
                .filter((hit) => hit.system.sourceKind !== 'projection');
        if (personalized.length === 0) return hits;
        const merged = new Map<string, MemorySearchHit>();
        const reservedPersonalized = Math.min(
            personalized.length,
            Math.ceil(limit / 4),
            hits.length === 0 ? limit : Math.max(0, limit - 1),
        );
        const personalizedKeys = new Set(
            personalized.map((hit) => memoryEntryKey(hit.entity, hit.id)),
        );
        const append = (
            candidates: readonly MemorySearchHit[],
            maxNew = Number.POSITIVE_INFINITY,
        ): void => {
            let added = 0;
            for (const hit of candidates) {
                if (merged.size === limit || added === maxNew) return;
                const key = memoryEntryKey(hit.entity, hit.id);
                if (merged.has(key)) continue;
                merged.set(key, hit);
                added += 1;
            }
        };
        append(hits, limit - reservedPersonalized);
        const selectedPersonalized = [...merged.keys()].filter(
            (key) => personalizedKeys.has(key),
        ).length;
        append(personalized, Math.max(0, reservedPersonalized - selectedPersonalized));
        append(hits);
        append(personalized);
        return Object.freeze([...merged.values()]);
    }

    /**
     * Entity-based personalization supplements topical results when their
     * wording cannot identify an implicit user-owned referent (for example,
     * "my phone"). A bounded personalized tail is reserved after the highest
     * ranked topical results. The team still selects the physical graph;
     * canonical Person and `about` edges select the participant without
     * reviving row-level user scopes.
     */
    private async userPromptContextFallback(
        request: MemoryPromptContextSearchRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
        userId: string,
        signal?: AbortSignal,
    ): Promise<readonly MemorySearchHit[]> {
        signal?.throwIfAborted();
        const access = await this.teamGraphWithPolicy(context, policyOverride);
        assertMemoryReadable(context, access.policy);
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const hits = await this.userContext.find({
            store: access.store,
            entities: access.entities,
            relations: access.relations,
            requestedEntities: request.entities,
            userId,
            limit,
            signal,
            isReadable: (node) => this.isCurrentReadableKnowledge(node),
        });
        return Object.freeze(hits.filter((hit) => {
            const entity = access.entities.get(hit.entity);
            return entity?.preview !== undefined && entity.preview !== null
                && isMemoryReviewActiveForModel(
                    entity,
                    hit.system.sourceKind,
                    hit.system.reviewState,
                );
        }));
    }

    private async recallWithPolicy(
        request: MemoryRecallRequest,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
    ): Promise<MemoryRecallResult> {
        context.signal?.throwIfAborted();
        assertMemoryReadable(context, policy);
        if (request.anchor !== undefined && request.query !== undefined) {
            throw new MemoryRequestError(
                'Memory recall accepts either a query or an anchor, not both.',
            );
        }
        if (request.anchor !== undefined && Object.keys(request.filter ?? {}).length > 0) {
            throw new MemoryRequestError('Memory recall filters require query-based recall, not an anchor.');
        }
        const historical = request.asOf !== undefined || request.validAt !== undefined;
        if (historical && request.anchor !== undefined) {
            throw new MemoryRequestError(
                'Historical memory recall accepts a query, not a live anchor.',
            );
        }
        if (historical && request.includeRelations === true) {
            throw new MemoryRequestError(
                'Historical memory recall cannot expand current relations.',
            );
        }
        const selected = await this.recallHits(request, context, policy);
        const access = await this.teamGraphWithPolicy(context, policy);
        const isModelFacingEntry = (entry: MemoryNode): boolean => {
            const entity = access.entities.get(entry.entity);
            return entity !== undefined
                && isMemoryReviewActiveForModel(
                    entity,
                    entry.system.sourceKind,
                    entry.system.reviewState,
                )
                && isModelVisibleMemoryEntrySafe(entry);
        };
        const hits = Object.freeze(selected.hits.filter(isModelFacingEntry));
        const lifecycleMarkers = await this.recallLifecycleMarkers(
            request,
            hits,
            selected.lifecycleMarkers,
            context,
            policy,
        );
        const contract = request.includeContract === true
            ? await this.describeCandidateContractWithPolicy(context, policy, request.entities)
            : undefined;
        if (request.includeRelations !== true) {
            await this.stampRecall(request, context, policy, hits);
            return Object.freeze({
                hits,
                lifecycleMarkers,
                ...(contract === undefined ? {} : {contract}),
            });
        }
        const relations = await this.expansion.expand({
            store: access.store,
            entities: access.entities,
            relations: access.relations,
            seeds: hits.map((hit) => ({entity: hit.entity, id: hit.id})),
            accept: isModelFacingEntry,
        });
        await this.stampRecall(request, context, policy, [
            ...hits,
            ...relations.map((relation) => relation.node),
        ]);
        return Object.freeze({
            hits,
            lifecycleMarkers,
            relations: Object.freeze(relations.map((relation) => ({...relation}))),
            ...(contract === undefined ? {} : {contract}),
        });
    }

    /**
     * Returns only the lifecycle of readable refs. Related nodes are never
     * hydrated, so an entity outside the caller allowlist cannot leak its kind,
     * id or payload through a lifecycle edge.
     */
    private async recallLifecycleMarkers(
        request: MemoryRecallRequest,
        hits: readonly MemorySearchHit[],
        initial: readonly MemoryLifecycleMarker[],
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
    ): Promise<readonly MemoryLifecycleMarker[]> {
        const markers = new Map<string, MemoryLifecycleMarker>();
        for (const marker of initial) addLifecycleMarker(markers, marker);
        for (const hit of hits) {
            addLifecycleMarker(markers, {
                entry: {entity: hit.entity, id: hit.id},
                state: hit.system.lifecycleState,
            });
        }
        if (request.asOf !== undefined || request.validAt !== undefined) {
            return Object.freeze([...markers.values()]);
        }

        const access = await this.teamGraphWithPolicy(context, policyOverride);
        const refs = new Map<string, MemoryNodeRef>();
        for (const hit of hits) {
            refs.set(memoryEntryKey(hit.entity, hit.id), {entity: hit.entity, id: hit.id});
        }
        for (const marker of initial) {
            refs.set(
                memoryEntryKey(marker.entry.entity, marker.entry.id),
                marker.entry,
            );
        }
        const selected = [...refs.values()];
        if (selected.length === 0) return Object.freeze([...markers.values()]);

        const edgeCollections: Readonly<Partial<Record<string, MemoryEdgeCollection>>> =
            access.store.edges;
        const contradicted = access.relations.has('contradicts')
            ? edgeCollections.contradicts
            : undefined;
        const supersedes = access.relations.has('supersedes')
            ? edgeCollections.supersedes
            : undefined;
        const storeRefs = selected.map(({entity, id}) => ({kind: entity, id}));
        const [contradictsFrom, contradictsTo, supersedesTo] = await Promise.all([
            contradicted?.bulkFindFrom(storeRefs, {
                limitPerInput: MEMORY_LIFECYCLE_EDGE_SCAN_PER_ENTRY,
            }) ?? Promise.resolve([]),
            contradicted?.bulkFindTo(storeRefs, {
                limitPerInput: MEMORY_LIFECYCLE_EDGE_SCAN_PER_ENTRY,
            }) ?? Promise.resolve([]),
            supersedes?.bulkFindTo(storeRefs, {
                limitPerInput: MEMORY_LIFECYCLE_EDGE_SCAN_PER_ENTRY,
            }) ?? Promise.resolve([]),
        ]);
        context.signal?.throwIfAborted();
        const now = Date.now();
        for (const [index, ref] of selected.entries()) {
            if (
                (contradictsFrom[index] ?? []).some((edge) =>
                    isLiveMemoryRelationAssertion(edge, now))
                || (contradictsTo[index] ?? []).some((edge) =>
                    isLiveMemoryRelationAssertion(edge, now))
            ) {
                addLifecycleMarker(markers, {entry: ref, state: 'contradicted'});
            }
            if ((supersedesTo[index] ?? []).some((edge) =>
                isLiveMemoryRelationAssertion(edge, now))) {
                addLifecycleMarker(markers, {entry: ref, state: 'superseded'});
            }
        }
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        return Object.freeze([...markers.values()].slice(0, limit));
    }

    /** The only write a recall may make: bounded best-effort usage stamps. */
    private async stampRecall(
        request: MemoryRecallRequest,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        entries: readonly MemoryAccessStampToken[],
    ): Promise<void> {
        if (request.asOf !== undefined || request.validAt !== undefined || entries.length === 0) {
            return;
        }
        context.signal?.throwIfAborted();
        const unique = new Map(entries.map((entry) => [
            `${entry.entity}\u0000${entry.id}`,
            entry,
        ]));
        const access = await this.teamGraphWithPolicy(context, policy);
        await this.accessStamps.stamp(access.store, [...unique.values()]);
    }

    /**
     * Which read a recall actually is. The three forms are mutually exclusive
     * by construction: an anchor names one entry, an `asOf` coordinate rules
     * out the search legs entirely, and everything else is a live search.
     */
    private async recallHits(
        request: MemoryRecallRequest,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
    ): Promise<MemoryRecallHitSelection> {
        if (request.anchor !== undefined) {
            return this.anchorHit(request.anchor, context, policy);
        }
        if (request.asOf !== undefined || request.validAt !== undefined) {
            return Object.freeze({
                hits: await this.historicalHits(request, context, policy),
                lifecycleMarkers: Object.freeze([]),
            });
        }
        return Object.freeze({
            hits: await this.searchWithPolicy(
                request,
                context,
                policy,
                {modelVisibleOnly: true},
            ),
            lifecycleMarkers: Object.freeze([]),
        });
    }

    /**
     * Recall against a pinned valid-time coordinate.
     *
     * A pinned view exposes `find` but refuses `search.fulltext` — the lexical
     * and vector indexes describe current rows only — so this enumerates under
     * the current-knowledge predicate and narrows in memory. See
     * `retrieval/memory-asof-scan.ts` for what that costs in precision.
     */
    private async historicalHits(
        request: MemoryRecallRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
    ): Promise<readonly MemorySearchHit[]> {
        const validAt = request.validAt;
        const validInstant = validAt === undefined ? Date.now() : Date.parse(validAt);
        if (!Number.isFinite(validInstant)) {
            throw new MemoryRequestError(
                `Memory recall validAt "${String(validAt)}" is not a valid ISO instant.`,
            );
        }
        const {entities: allowed, store, historyEnabled} = await this.teamGraphWithPolicy(
            context,
            policyOverride,
        );
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const entities = resolveSearchEntities(allowed, request.entities);
        const filter = resolveFilter(request, entities);
        let candidates: readonly MemoryAsOfCandidate[];
        if (request.asOf === undefined) {
            candidates = await this.enumerate({
                reader: store.asOf(validAt as string),
                entities,
                where: this.currentKnowledgeWhere(request, {pinned: true, entities}),
                entityWhere: modelFacingMemoryReviewPredicate,
            });
        } else {
            if (!historyEnabled) throw new MemoryHistoryUnavailableError();
            let checkpoint: ReturnType<typeof asRecordedInstant>;
            try {
                checkpoint = asRecordedInstant(request.asOf);
            } catch {
                throw new MemoryRequestError(
                    `Memory recall asOf "${request.asOf}" is not a valid recorded checkpoint.`,
                );
            }
            const reader = validAt === undefined
                ? store.asOfRecorded(checkpoint)
                : store.asOf(validAt).asOfRecorded(checkpoint);
            candidates = await this.enumerateRecorded({
                reader,
                entities,
                accept: (candidate) => isHistoricalKnowledge(candidate.node)
                    && isModelFacingMemoryCandidate(candidate)
                    && Object.entries(filter).every(([field, value]) => candidate.node[field] === value),
            });
        }
        return rankMemoryAsOfCandidates({
            candidates: candidates.filter(isModelFacingMemoryCandidate),
            ...(request.query === undefined ? {} : {query: request.query}),
            limit,
            weights: this.config.memoryRetrievalWeights,
            halfLifeDays: this.config.memoryRetrievalRecencyHalfLifeDays,
            now: validInstant,
        });
    }

    /**
     * The anchored form: the caller already knows the entry and wants its
     * neighbourhood, not a guess at a query that would find it again. The
     * entry is loaded through the same readability assertion as any other
     * direct read, so anchoring cannot reach outside the selected team graph.
     */
    private async anchorHit(
        anchor: MemoryNodeRef,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
    ): Promise<MemoryRecallHitSelection> {
        const {policy, entities, store} = await this.teamGraphWithPolicy(context, policyOverride);
        const entity = requireEntity(entities, anchor.entity);
        context.signal?.throwIfAborted();
        const node = await store.nodes[entity.name].getById(
            anchor.id,
            {temporalMode: 'includeEnded'},
        );
        context.signal?.throwIfAborted();
        assertMemoryReadable(context, policy);
        if (node === null || node === undefined) {
            throw missingMemoryEntry(anchor);
        }
        if (!this.isCurrentReadableKnowledge(node)) {
            const state = toMemoryNode(entity, node).system.lifecycleState;
            if (state === 'active') throw missingMemoryEntry(anchor);
            return Object.freeze({
                hits: Object.freeze([]),
                lifecycleMarkers: Object.freeze([{
                    entry: Object.freeze({entity: entity.name, id: anchor.id}),
                    state,
                }]),
            });
        }
        return Object.freeze({
            hits: Object.freeze([{...toMemoryNode(entity, node), score: 1}]),
            lifecycleMarkers: Object.freeze([]),
        });
    }

    private async describeCandidateContractWithPolicy(
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        entities?: readonly string[],
    ): Promise<Readonly<{
        memoryDefinitionDigest: string;
        jsonSchema: Readonly<Record<string, unknown>>;
        omittedEntities?: readonly string[];
        evidenceSources?: readonly Readonly<{ref: string; kind: string; role?: string; observedAt?: string; messageId?: string; runId?: string}>[];
    }>> {
        const access = await this.teamGraphWithPolicy(context, policy);
        const definitions = selectedDefinitions(access);
        // A recall that already named its entity kinds is asking about those kinds, so the
        // contract answers about those kinds. The digest stays whole-catalogue: it identifies
        // the active definitions, and narrowing the view must not make it look like a
        // different graph.
        const narrowed = narrowDefinitions(definitions, entities);
        const selection = selectContractEntities(
            narrowed,
            Math.floor(this.config.mcpToolResultMaxBytes / MEMORY_CONTRACT_BYTE_SHARE),
            true,
        );
        const compiled = compileMemoryCandidateContract(Object.freeze({
            activationDigest: narrowed.activationDigest,
            entities: new Map(selection.entities.map((entity) => [entity.name, entity])),
            relations: narrowed.relations,
        }), {evidenceReferences: true});
        return Object.freeze({
            memoryDefinitionDigest: computeMemoryDefinitionDigest(definitions),
            jsonSchema: compiled.jsonSchema,
            ...(context.memoryEvidenceRegistry === undefined ? {} : {
                evidenceSources: context.memoryEvidenceRegistry.entries.filter((entry) => entry.kind === 'agent_run'
                    ? definitions.entities.has('AgentRunSource')
                    : definitions.entities.has('MessageSource') && definitions.entities.has('ConversationSource')
                        && (entry.author === undefined || definitions.entities.has('PrincipalIdentity')
                            && (entry.author.canonicalUserId === undefined || definitions.entities.has('Person'))))
                    .map((entry) => entry.kind === 'message'
                    ? {ref: entry.ref, kind: entry.kind, role: entry.role, observedAt: entry.observedAt, messageId: entry.messageId}
                    : {ref: entry.ref, kind: entry.kind, runId: entry.runId}),
            }),
            ...(selection.omitted.length === 0 ? {} : {omittedEntities: selection.omitted}),
        });
    }

    async remember(
        request: MemoryRememberRequest,
        context: McpToolContext,
    ): Promise<MemoryRememberResult> {
        return this.rememberWithPolicy(request, context, this.policyFor(context));
    }

    /**
     * Opaque confirmation coordinates for proposed team-level policy authored by
     * the current canonical user. Payload fields are deliberately not returned.
     */
    async listPendingReviewConfirmations(
        context: McpToolContext,
        limit = 8,
    ): Promise<readonly MemoryPendingReviewConfirmation[]> {
        context.signal?.throwIfAborted();
        const callerAccess = await this.teamGraph(context);
        assertMemoryReadable(context, callerAccess.policy);
        if (!callerAccess.policy.write) return Object.freeze([]);
        const teamId = context.teamId?.trim();
        const userId = context.userId?.trim();
        if (!teamId || !userId) return Object.freeze([]);

        const boundedLimit = Math.max(0, Math.min(Math.trunc(limit), 25));
        if (boundedLimit === 0) return Object.freeze([]);
        const access = await this.teamGraphWithPolicy(context, FORMATION_MEMORY_POLICY);
        const definitions = selectedDefinitions(access);
        return access.store.transaction(async (transaction) => {
            const actor = await this.findCanonicalPerson(
                canonicalPersonKey(userId),
                definitions,
                transaction,
            );
            if (actor === null) return Object.freeze([]);
            const actorKey = canonicalPersonAuthority(actor);
            if (actorKey === null) return Object.freeze([]);
            const results: MemoryPendingReviewConfirmation[] = [];
            for (const entityName of ['OperatingRule', 'Preference'] as const) {
                if (!callerAccess.entities.has(entityName)) continue;
                const entity = definitions.entities.get(entityName);
                const collection = transaction.nodes[entityName];
                if (entity === undefined) continue;
                const nodes = await collection.find({
                    where: (node) => node[MEMORY_SOURCE_KIND_PROPERTY].eq('formation_auto')
                        .and(node[MEMORY_REVIEW_STATE_PROPERTY].eq('proposed')
                            .or(node[MEMORY_REVIEW_STATE_PROPERTY].isNull()))
                        .and(currentKnowledgePredicate(node)),
                    limit: MEMORY_ENUMERATION_SCAN_CAP,
                });
                for (const node of nodes) {
                    context.signal?.throwIfAborted();
                    if (
                        !isMemoryReviewProposed(
                            entity,
                            node[MEMORY_SOURCE_KIND_PROPERTY],
                            node[MEMORY_REVIEW_STATE_PROPERTY],
                        )
                        || !await this.isTeamReviewSubject(
                            {entity: entityName, id: node.id},
                            teamId,
                            definitions,
                            transaction,
                        )
                    ) continue;
                    const saved: AppliedMemoryCandidate = {
                        entity,
                        node,
                        result: {...toMemoryNode(entity, node), action: 'found'},
                        createdForCandidate: false,
                    };
                    const authors = await this.independentFormationAuthors(
                        saved,
                        definitions,
                        transaction,
                        true,
                    );
                    if (!authors.has(actorKey)) continue;
                    results.push(Object.freeze({
                        entity: entityName,
                        id: node.id,
                        expectedVersion: node.meta.version,
                    }));
                }
            }
            return Object.freeze(results
                .sort((left, right) => left.entity.localeCompare(right.entity)
                    || left.id.localeCompare(right.id))
                .slice(0, boundedLimit));
        });
    }

    async confirm(
        request: MemoryConfirmRequest,
        context: McpToolContext,
    ): Promise<MemoryConfirmResult> {
        context.signal?.throwIfAborted();
        const confirmation = requireReviewConfirmationEvidence(request, context);
        const callerAccess = await this.teamGraph(context);
        assertMemoryWritable(context, callerAccess.policy);
        requireEntity(callerAccess.entities, request.entity);

        const access = await this.teamGraphWithPolicy(context, FORMATION_MEMORY_POLICY);
        const definitions = selectedDefinitions(access);
        return access.store.transaction(async (transaction) => {
            context.signal?.throwIfAborted();
            const entity = requireEntity(definitions.entities, request.entity);
            const node = requireCurrentWritableNode(
                await transaction.nodes[entity.name].getById(request.id),
                {entity: entity.name, id: request.id},
                context,
                callerAccess.policy,
            );
            assertExpectedMemoryVersion(node, request.expectedVersion);
            if (
                !isFormationOwned(node)
                || !isMemoryReviewProposed(
                    entity,
                    node[MEMORY_SOURCE_KIND_PROPERTY],
                    node[MEMORY_REVIEW_STATE_PROPERTY],
                )
            ) {
                throw new MemoryAccessDeniedError(
                    'Only a proposed automatically formed memory entry can be confirmed.',
                );
            }

            const teamId = context.teamId?.trim();
            const userId = context.userId?.trim();
            if (!teamId || !userId) {
                throw new MemoryAccessDeniedError(
                    'Memory confirmation requires canonical team and user principals.',
                );
            }
            const actor = await this.requireCanonicalPerson(
                canonicalPersonKey(userId),
                definitions,
                transaction,
            );
            await this.assertTeamReviewSubject(
                {entity: entity.name, id: node.id},
                teamId,
                definitions,
                transaction,
            );
            const saved: AppliedMemoryCandidate = {
                entity,
                node,
                result: {...toMemoryNode(entity, node), action: 'found'},
                createdForCandidate: false,
            };
            const originalAuthors = await this.independentFormationAuthors(
                saved,
                definitions,
                transaction,
                true,
            );
            const actorAuthority = canonicalPersonAuthority(actor);
            if (actorAuthority === null || !originalAuthors.has(actorAuthority)) {
                throw new MemoryAccessDeniedError(
                    'Only an original canonical author may explicitly confirm this memory entry.',
                );
            }

            const candidateRef = 'review-confirmation-target';
            const candidate: MemoryCandidate = {
                ref: candidateRef,
                entity: entity.name,
                data: toPayload(entity, node),
                relations: [],
                evidenceRefs: [confirmation.ref],
            };
            const evidenceRegistry = MemoryEvidenceRegistrySchema.parse({
                version: 1,
                entries: [confirmation],
            });
            const materialized = await this.materializeEvidence({
                candidates: [candidate],
                applied: new Map([[candidateRef, saved]]),
                registry: evidenceRegistry,
                context,
                definitions,
                arbitrationDefinitions: access.activeDefinitions,
                transaction,
                evidenceOnlyRefs: new Set([candidateRef]),
                claimWriteAuthority: 'review_confirmation',
            });
            await this.applyCandidateRelations(
                materialized.candidates,
                materialized.applied,
                context,
                FORMATION_MEMORY_POLICY,
                definitions,
                transaction,
                stableSha256({
                    operation: 'memory_review_confirmation',
                    target: request,
                    source: {
                        sourceType: confirmation.sourceType,
                        sessionId: confirmation.sessionId,
                        messageId: confirmation.messageId,
                    },
                }),
                'review_confirmation',
            );
            const updated = await transaction.nodes[entity.name].update(node.id, {
                [MEMORY_REVIEW_STATE_PROPERTY]: 'active',
            });
            const evidence = materialized.applied.get(confirmation.ref);
            if (evidence === undefined || evidence.entity.name !== 'MessageSource') {
                throw new Error('Memory confirmation evidence was not materialized.');
            }
            return Object.freeze({
                confirmed: true as const,
                entry: toMemoryNode(entity, updated),
                actor: Object.freeze({entity: 'Person', id: actor.id}),
                evidence: Object.freeze({entity: 'MessageSource', id: evidence.node.id}),
            });
        });
    }

    async adoptAsAdministrator(request: MemoryConfirmRequest, context: McpToolContext): Promise<MemoryNode> {
        const authority = administratorMemoryContext(context);
        if (authority === undefined) {
            throw new MemoryAccessDeniedError('Administrator memory authority is required.');
        }
        const access = await this.teamGraph(context);
        const entity = requireEntity(access.entities, request.entity);
        return access.store.transaction(async (transaction) => {
            const node = requireCurrentWritableNode(await transaction.nodes[entity.name].getById(request.id),
                request, context, access.policy);
            assertExpectedMemoryVersion(node, request.expectedVersion);
            if (!isAutomaticFormationReviewPending(entity, node)) {
                throw new MemoryRequestError('Only a pending automatic proposal can be approved.');
            }
            const updated = await transaction.nodes[entity.name].update(node.id, {
                [MEMORY_REVIEW_STATE_PROPERTY]: 'active',
                sproutAdministratorActorId: authority.actorUserId,
                sproutAdministratorAuditId: authority.auditId,
            });
            return toMemoryNode(entity, updated);
        });
    }

    private async requireCanonicalPerson(
        key: string,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<MemoryStoreNode> {
        const canonical = await this.findCanonicalPerson(key, definitions, transaction);
        if (canonical !== null) return canonical;
        throw new MemoryAccessDeniedError(
            'Memory confirmation actor does not resolve to one canonical Person.',
        );
    }

    private async findCanonicalPerson(
        key: string,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<MemoryStoreNode | null> {
        const person = requireEntity(definitions.entities, 'Person');
        const matches = await transaction.nodes[person.name].find({
            where: (node) => node.key.eq(key).and(currentKnowledgePredicate(node)),
            limit: 2,
        });
        const match = matches.length === 1 ? matches[0] : undefined;
        return match !== undefined && canonicalPersonAuthority(match) !== null
            ? match
            : null;
    }

    private async assertTeamReviewSubject(
        target: MemoryNodeRef,
        teamId: string,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<void> {
        if (await this.isTeamReviewSubject(target, teamId, definitions, transaction)) return;
        throw new MemoryAccessDeniedError(
            'Explicit review confirmation applies only to the current team root.',
        );
    }

    private async isTeamReviewSubject(
        target: MemoryNodeRef,
        teamId: string,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<boolean> {
        const relation = definitions.relations.get('about');
        const team = requireEntity(definitions.entities, 'Team');
        if (relation === undefined) return false;
        const teamRoots = await transaction.nodes[team.name].find({
            where: (node) => node.key.eq(canonicalTeamKey(teamId))
                .and(currentKnowledgePredicate(node)),
            limit: 2,
        });
        const teamRoot = teamRoots.at(0);
        const subjects = (await transaction.edges[relation.name].findFrom({
            id: target.id,
            kind: target.entity,
        })).filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()));
        return !(
            teamRoots.length !== 1
            || teamRoot === undefined
            || !isCanonicalTeamRootNode(team, teamRoot, teamId)
            || subjects.length === 0
            || subjects.some((edge) => (
                edge.toKind !== team.name || edge.toId !== teamRoot.id
            ))
        );
    }

    private async rememberWithPolicy(
        request: MemoryRememberRequest,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        options: MemoryRememberWriteOptions = {},
    ): Promise<MemoryRememberResult> {
        context.signal?.throwIfAborted();
        if (request.candidates.length === 0) {
            throw new MemoryRequestError('Memory remember requires at least one candidate.');
        }
        assertMemoryContentSafe(request);
        const access = await this.teamGraphWithPolicy(context, policy);
        assertMemoryWritable(context, access.policy);
        const definitions = selectedDefinitions(access);
        const retryIdentity = rememberRetryIdentity(context);
        const requestDigest = stableSha256(request);
        if (retryIdentity !== null) {
            const committed = await readRememberJournalReceipt(access.store, retryIdentity);
            if (committed !== null) {
                assertRememberJournalRequest(committed, requestDigest);
                return this.rememberJournalReplayResult(
                    committed,
                    context,
                    access.policy,
                    definitions,
                    access.store,
                );
            }
        }

        const intent = clampIntentImportance(
            parseIntent(request.intent),
            Math.min(access.policy.maxImportance, options.maxImportance ?? 1),
        );
        const contract = compileMemoryCandidateContract(definitions, {
            sourceReferences: options.sourceReferences ?? false,
            evidenceReferences: true,
        });
        const batch = parseCandidateBatch(contract, {candidates: request.candidates});
        assertMemoryContentSafe(batch);
        const preconditions = validateRememberPreconditions(request.preconditions, batch.candidates, definitions.entities);
        // The intent is part of the request, so it is part of what "the same
        // request again" means: a retry that states a different importance is a
        // different write, not a replay of this one.
        const operationDigest = rememberOperationDigest(
            retryIdentity,
            contract,
            {batch, intent},
        );
        // One batched provider call for the whole request, outside the write
        // lock. See `prepareEmbeddings`.
        const prepared = options.prepareEmbeddings === false
            ? new Map<string, PreparedEmbedding>()
            : await this.prepareEmbeddings(
                batch.candidates.map((candidate) => ({
                    key: candidate.ref,
                    entity: requireEntity(definitions.entities, candidate.entity),
                    payload: this.parsePayload(
                        requireEntity(definitions.entities, candidate.entity),
                        candidate.data,
                    ),
                })),
                {signal: context.signal, attribution: embeddingAttribution(context, 'write')},
            );
        context.signal?.throwIfAborted();

        return access.store.transaction(async (transaction) => {
            if (retryIdentity !== null) {
                const committed = await readRememberJournalReceipt(transaction, retryIdentity);
                if (committed !== null) {
                    assertRememberJournalRequest(committed, requestDigest);
                    return this.rememberJournalReplayResult(
                        committed,
                        context,
                        access.policy,
                        definitions,
                        transaction,
                    );
                }
            }
            const applied = await this.applyCandidateNodes(
                batch.candidates,
                context,
                access.policy,
                definitions,
                transaction,
                operationDigest,
                prepared,
                intent,
                options.naturalKeySourceKind ?? null,
                options.sourceKind ?? null,
                preconditions,
            );
            const evidence = await this.materializeEvidence({
                candidates: batch.candidates,
                applied,
                registry: context.memoryEvidenceRegistry ?? EMPTY_MEMORY_EVIDENCE_REGISTRY,
                context,
                definitions,
                arbitrationDefinitions: access.activeDefinitions,
                transaction,
                claimWriteAuthority: 'ordinary',
            });
            const relations = await this.applyCandidateRelations(
                evidence.candidates,
                evidence.applied,
                context,
                access.policy,
                definitions,
                transaction,
                operationDigest,
            );
            const retainedCandidates = batch.candidates.filter(
                (candidate) => evidence.applied.get(candidate.ref)?.suppressed !== true,
            );
            const result: MemoryRememberResult = Object.freeze({
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                entries: Object.freeze(retainedCandidates.map((candidate) => {
                    const saved = evidence.applied.get(candidate.ref);
                    if (saved === undefined) {
                        throw new Error(`Memory candidate "${candidate.ref}" was not applied.`);
                    }
                    return saved.result;
                })),
                relations: Object.freeze(relations),
            });
            if (retryIdentity !== null) {
                const replayReceiptId = memoryRememberJournalId(retryIdentity);
                const replaySaved = this.history?.saveReplay(access.teamId, replayReceiptId, result) ?? false;
                const receipt: MemoryRememberJournalReceipt = {
                    version: 2,
                    ...(replaySaved ? {replayReceiptId} : {}),
                    memoryDefinitionDigest: result.memoryDefinitionDigest,
                    requestDigest,
                    entries: result.entries.map(({entity, id}) => ({entity, id})),
                    relations: result.relations.map(({relation, id}) => ({relation, id})),
                };
                await transaction.nodes[MEMORY_REMEMBER_JOURNAL_KIND].create(
                    receipt,
                    {id: memoryRememberJournalId(retryIdentity)},
                );
            }
            return result;
        }).catch(async (error: unknown): Promise<MemoryRememberResult> => {
            if (!(error instanceof MemoryRememberConflictError)) throw error;
            const result: MemoryRememberResult = Object.freeze({
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                entries: Object.freeze([]),
                relations: Object.freeze([]),
                conflict: error.conflict,
            });
            if (retryIdentity === null) return result;
            return access.store.transaction(async (transaction) => {
                const committed = await readRememberJournalReceipt(transaction, retryIdentity);
                if (committed !== null) {
                    assertRememberJournalRequest(committed, requestDigest);
                    return this.rememberJournalReplayResult(committed, context, access.policy, definitions, transaction);
                }
                await transaction.nodes[MEMORY_REMEMBER_JOURNAL_KIND].create({
                    version: 1,
                    memoryDefinitionDigest: result.memoryDefinitionDigest,
                    requestDigest,
                    entries: [],
                    relations: [],
                    conflict: error.conflict,
                }, {id: memoryRememberJournalId(retryIdentity)});
                return result;
            });
        });
    }

    private rememberJournalReplayResult(
        receipt: MemoryRememberJournalReceipt,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        definitions: MemoryGraphDefinitions,
        _store: MemoryStoreCollections,
    ): MemoryRememberResult {
        if (receipt.conflict !== undefined) {
            return Object.freeze({memoryDefinitionDigest: receipt.memoryDefinitionDigest,
                entries: Object.freeze([]), relations: Object.freeze([]), conflict: receipt.conflict});
        }
        assertMemoryReadable(context, policy);
        const historical = receipt.version === 2 && receipt.replayReceiptId !== undefined && context.teamId !== undefined
            ? this.history?.readReplay(context.teamId, receipt.replayReceiptId) : null;
        if (historical === null || historical === undefined) {
            return {memoryDefinitionDigest: receipt.memoryDefinitionDigest, entries: [], relations: [], historyStatus: 'unavailable'};
        }
        const result = MemoryRememberOutputSchema.parse(historical);
        return {...result, historyStatus: 'available',
            entries: result.entries.filter((entry) => definitions.entities.has(entry.entity)),
            relations: result.relations.filter((edge) => definitions.relations.has(edge.relation)
                && definitions.entities.has(edge.from.entity) && definitions.entities.has(edge.to.entity))};
    }

    async rememberForWorkflow(
        request: MemoryRememberRequest,
        context: McpToolContext,
    ): Promise<MemoryRememberResult> {
        return this.rememberWithPolicy(
            automaticMemoryRequest(request),
            context,
            WORKFLOW_MEMORY_WRITE_POLICY,
        );
    }

    /**
     * Event projections run inside terminal-event delivery. They store lexical
     * payloads only: a remote embedding call here could hold the result outbox
     * past its deadline after the channel reply was already sent. Operator-run
     * backfill owns vector enrichment for these rows.
     */
    async rememberForProjection(
        request: MemoryRememberRequest,
        context: McpToolContext,
    ): Promise<MemoryRememberResult> {
        return this.rememberWithPolicy(
            automaticMemoryRequest(request),
            context,
            WORKFLOW_MEMORY_WRITE_POLICY,
            {
                maxImportance: finiteUnitIntervalOrDefault(
                    this.config.memoryProjectionMaxImportance,
                    DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
                ),
                prepareEmbeddings: false,
                naturalKeySourceKind: 'projection',
                sourceKind: 'projection',
                sourceReferences: true,
            },
        );
    }

    /**
     * The publication path of automatic memory formation.
     *
     * It exists as its own entry point for two reasons. The first is mechanical:
     * `memory-curator` is defined in code, not in `agents/*.yaml`, so
     * `policyFor` would resolve `MISSING_MEMORY_POLICY` and the write would be
     * refused with nothing to show for it — the policy has to be stated inline.
     *
     * The second is the rule this whole path exists to enforce. Everything
     * written here is stamped `formation_auto`, its importance is clamped so an
     * automatic entry can never outrank one a person asked for, and — the part
     * that matters — it may only rewrite or retire entries that are themselves
     * `formation_auto`. A targeted or natural-key write that would mutate a
     * foreign row is dropped and returned in `blocked`. A distinct claim-slot
     * candidate may be retained for lifecycle audit, but engine-owned arbitration
     * immediately closes it behind the foreign winner and writes applicable
     * `supersedes`/`contradicts` relations. These checks live here rather than in
     * model output because a silent overwrite of foreign knowledge would be hard
     * to detect after publication.
     */
    async rememberForFormation(
        request: MemoryFormationPublishRequest,
        context: McpToolContext,
        provenance: MemoryFormationProvenance,
        options: Readonly<{signal?: AbortSignal}> = {},
    ): Promise<MemoryFormationPublishResult> {
        options.signal?.throwIfAborted();
        const retryKey = context.idempotencyKey?.trim();
        if (retryKey !== provenance.jobId) {
            throw new MemoryRequestError(
                'Formation publication requires the job id as its idempotency key.',
                'publication_request',
            );
        }
        if (
            provenance.operationId !== undefined
            && (
                !/^sha256:[a-f0-9]{64}$/u.test(provenance.operationId)
                || provenance.operationId !== memoryFormationOperationId(
                    provenance.jobId,
                    provenance.memoryDefinitionDigest,
                    request,
                )
            )
        ) {
            throw new MemoryRequestError('Formation publication operation id is invalid.',
                'publication_request');
        }
        const access = await this.teamGraphWithPolicy(context, FORMATION_MEMORY_POLICY);
        assertMemoryWritable(context, access.policy);
        if (provenance.operationId !== undefined) {
            const committed = await readFormationJournalReceipt(
                access.store,
                provenance.operationId,
            );
            if (committed !== null) {
                return formationJournalReplayResult(
                    provenance.memoryDefinitionDigest,
                    committed,
                );
            }
        }
        const definitions = selectedDefinitions(access);
        const contract = compileMemoryCandidateContract(definitions, {
            maxCandidates: FORMATION_PUBLISH_MAX_CANDIDATES,
            maxSerializedBytes: FORMATION_PUBLISH_MAX_BYTES,
            sourceReferences: true,
        });
        const intent = clampFormationIntent(parseIntent(request.intent), provenance.maxImportance);
        const requested = parseCandidateBatch(contract, {candidates: request.candidates});
        const candidateIntents = new Map(requested.candidates.map((candidate) => {
            if (candidate.observation === 'recalled') {
                throw new MemoryRequestError('Recalled memory is not independent formation evidence.',
                'publication_request');
            }
            const candidateIntent = clampFormationIntent(parseIntent({
                ...intent,
                ...request.candidateIntents?.[candidate.ref],
                ...(candidate.observation === 'current' ? {volatility: 'live'} : {}),
                ...(candidate.observation === 'historical' ? {volatility: 'stable'} : {}),
            }), provenance.maxImportance);
            if (candidate.observation === 'current' && candidateIntent.observedAt === undefined) {
                throw new MemoryRequestError('A current formation observation requires its source timestamp.',
                'publication_request');
            }
            return [candidate.ref, candidateIntent] as const;
        }));
        const evidenceRegistry = MemoryEvidenceRegistrySchema.parse(
            request.evidenceRegistry ?? EMPTY_MEMORY_EVIDENCE_REGISTRY,
        );
        assertTrustedFormationPersonLinks(requested.candidates, evidenceRegistry);
        assertMemoryContentSafe(requested);
        assertUniqueFormationCandidateIdentities(requested.candidates, definitions.entities);
        const invalidations = request.invalidate ?? [];
        const evidenceTargets = request.evidenceTargets ?? {};
        const slotSources = request.slotSources ?? {};
        const evidenceTargetRefs = new Set(Object.keys(evidenceTargets));
        assertMemoryContentSafe([
            ...Object.values(request.targets ?? {}).map(({explanation}) => explanation ?? ''),
            ...invalidations.map(({explanation}) => explanation ?? ''),
        ]);
        assertFormationEvidenceTargetReferences(
            requested.candidates,
            request.targets ?? {},
            evidenceTargets,
        );
        assertUniqueFormationMutationTargets(
            request.targets ?? {},
            invalidations,
            Object.values(evidenceTargets),
        );
        assertFormationSlotSourceReferences(requested.candidates, definitions.entities, slotSources,
            request.targets ?? {}, evidenceTargets, invalidations);
        const invalidatedAt = request.invalidatedAt === undefined
            ? null
            : MemoryObservedAtSchema.parse(request.invalidatedAt);
        if (invalidations.length > 0 && invalidatedAt === null) {
            throw new MemoryRequestError(
                'Formation invalidation requires a stable invalidatedAt instant.',
                'publication_request',
            );
        }
        const operationDigest = provenance.operationId ?? retryOperationDigest(
            context,
            contract,
            {
                batch: requested,
                intent,
                candidateIntents: Object.fromEntries(candidateIntents),
                evidenceRegistry,
                targets: request.targets ?? {},
                evidenceTargets,
                ...(Object.keys(slotSources).length === 0 ? {} : {slotSources}),
                invalidate: invalidations,
                invalidatedAt,
            },
            provenance.memoryDefinitionDigest,
        );
        if (operationDigest === null) {
            throw new Error('Formation publication operation digest was not resolved.');
        }
        if (!/^sha256:[a-f0-9]{64}$/u.test(operationDigest)) {
            throw new MemoryRequestError('Formation publication operation id is invalid.',
                'publication_request');
        }
        const prepared = await this.prepareEmbeddings(
            requested.candidates
                .filter((candidate) => !evidenceTargetRefs.has(candidate.ref))
                .map((candidate) => ({
                key: candidate.ref,
                entity: requireEntity(definitions.entities, candidate.entity),
                payload: this.parsePayload(
                    requireEntity(definitions.entities, candidate.entity),
                    candidate.data,
                ),
                })),
            {signal: options.signal ?? context.signal, attribution: embeddingAttribution(context, 'formation')},
        );
        options.signal?.throwIfAborted();

        return access.store.transaction(async (transaction) => {
            const committed = await readFormationJournalReceipt(transaction, operationDigest);
            if (committed !== null) {
                return formationJournalReplayResult(
                    provenance.memoryDefinitionDigest,
                    committed,
                );
            }
            const boundCandidates = await this.bindFormationSlotSources({
                candidates: requested.candidates, slotSources, evidenceRegistry, context,
                definitions, transaction,
            });
            const blocked: MemoryNodeRef[] = [];
            const admitted: MemoryCandidate[] = [];
            const preapplied = new Map<string, AppliedMemoryCandidate>();
            const targets = new Map(Object.entries(request.targets ?? {}));
            const evidenceTargetMap = new Map(Object.entries(evidenceTargets));
            const evidenceOnlyRefs = new Set<string>();
            const existingSubjects = new Map<string, MemoryNodeRef>();
            const mutationReservations = new Map<string, string>();
            for (const [ref, target] of targets) {
                mutationReservations.set(
                    formationMutationKey(target.entity, target.id),
                    `candidate:${ref}`,
                );
            }
            for (const [index, target] of invalidations.entries()) {
                mutationReservations.set(
                    formationMutationKey(target.entity, target.id),
                    `invalidation:${String(index)}`,
                );
            }
            for (const candidate of boundCandidates) {
                const entity = requireEntity(definitions.entities, candidate.entity);
                const payload = this.parsePayload(entity, candidate.data);
                const evidenceTarget = evidenceTargetMap.get(candidate.ref);
                if (evidenceTarget !== undefined) {
                    const resolved = await this.resolveFormationEvidenceTarget({
                        entity,
                        target: evidenceTarget,
                        transaction,
                    });
                    if (resolved === null) {
                        blocked.push({entity: evidenceTarget.entity, id: evidenceTarget.id});
                        continue;
                    }
                    preapplied.set(candidate.ref, {
                        entity,
                        node: resolved,
                        result: {...toMemoryNode(entity, resolved), action: 'found'},
                        createdForCandidate: false,
                    });
                    evidenceOnlyRefs.add(candidate.ref);
                    admitted.push(candidate);
                    continue;
                }
                const target = targets.get(candidate.ref);
                if (target === undefined) {
                    const identityTarget = await this.findFormationPersonIdentityTarget({
                        candidate,
                        payload,
                        registry: evidenceRegistry,
                        definitions,
                        transaction,
                    });
                    if (identityTarget !== null) {
                        preapplied.set(candidate.ref, {
                            entity,
                            node: identityTarget,
                            result: {...toMemoryNode(entity, identityTarget), action: 'found'},
                            createdForCandidate: false,
                        });
                        evidenceOnlyRefs.add(candidate.ref);
                        admitted.push(candidate);
                        continue;
                    }
                }
                const collision = await this.findFormationCollision({
                    candidateRef: candidate.ref,
                    entity,
                    payload,
                    context,
                    target,
                    transaction,
                    prepared: prepared.get(candidate.ref),
                    intent: candidateIntents.get(candidate.ref) ?? intent,
                    operationId: operationDigest,
                    mutationReservations,
                });
                if ('blocked' in collision) {
                    blocked.push(collision.blocked);
                    if (target === undefined
                        && entity.identityConstraint !== null
                        && entity.claim === null
                        && entity.descriptor.contextSubject !== undefined
                        && mutationReservations.get(formationMutationKey(entity.name, collision.blocked.id))
                            === `candidate:${candidate.ref}`
                        && isMemoryReadable(context, access.policy)) {
                        const subject = await transaction.nodes[entity.name].getById(collision.blocked.id);
                        if (subject !== null && subject !== undefined
                            && this.isCurrentReadableKnowledge(subject)
                            && !isExplicitlyForgotten(subject)
                            && isModelFacingMemoryStoreEntry(entity, subject)
                            && identityUnchanged(entity, subject, payload)) {
                            existingSubjects.set(candidate.ref, {entity: entity.name, id: subject.id});
                        }
                    }
                    continue;
                }
                if ('tombstoned' in collision) continue;
                if (collision.resolved !== null) {
                    preapplied.set(candidate.ref, {
                        entity,
                        node: collision.resolved.node,
                        result: {
                            ...toMemoryNode(entity, collision.resolved.node),
                            action: collision.resolved.action,
                        },
                        createdForCandidate: collision.resolved.action === 'created',
                        replayed: collision.resolved.replayed,
                    });
                }
                admitted.push(candidate);
            }
            const resolved = retainResolvedMemorySubjects(rebindMemoryCandidateTargets(admitted, existingSubjects));
            const retained = new Set(resolved.map(({ref}) => ref));
            const candidates = resolved.map((candidate): MemoryCandidate => ({
                ...candidate,
                relations: candidate.relations.filter(
                    (relation) => !('candidateRef' in relation.target)
                        || retained.has(relation.target.candidateRef),
                ),
            }));

            const applied = await this.applyFormationNodes({
                candidates,
                targets,
                context,
                definitions,
                transaction,
                operationDigest,
                prepared,
                intent,
                candidateIntents,
                preapplied,
                effectiveAt: invalidatedAt ?? undefined,
            });
            const evidence = await this.materializeEvidence({
                candidates,
                applied,
                registry: evidenceRegistry,
                context,
                definitions,
                arbitrationDefinitions: access.activeDefinitions,
                transaction,
                evidenceOnlyRefs,
                claimWriteAuthority: 'formation',
            });
            const retainedCandidates = candidates.filter(
                (candidate) => evidence.applied.get(candidate.ref)?.suppressed !== true,
            );
            const writtenCandidates = retainedCandidates.filter(
                (candidate) => !evidenceOnlyRefs.has(candidate.ref),
            );
            let allInvalidationsReplayed = invalidations.length > 0;
            const invalidated: MemoryNodeRef[] = [];
            for (const entry of invalidations) {
                const entity = requireEntity(definitions.entities, entry.entity);
                const collection = transaction.nodes[entity.name];
                const node = await collection.getById(entry.id, {temporalMode: 'includeEnded'});
                if (node === null || node === undefined) {
                    allInvalidationsReplayed = false;
                    blocked.push({entity: entity.name, id: entry.id});
                    continue;
                }
                if (hasFormationOperation(node, operationDigest)) {
                    invalidated.push({entity: entity.name, id: entry.id});
                    continue;
                }
                if (
                    !isCurrentKnowledge(node)
                    || isExplicitlyForgotten(node)
                    || !isFormationOwned(node)
                    || isAutomaticFormationReviewProtected(entity, node)
                    || !matchesFormationExpectedState(entity, node, entry)
                ) {
                    allInvalidationsReplayed = false;
                    blocked.push({entity: entity.name, id: entry.id});
                    continue;
                }
                assertMemoryForgettable(context, access.policy);
                if (invalidatedAt === null) {
                    throw new Error('Formation invalidation instant was not resolved.');
                }
                if (entry.reason === 'wrong') {
                    await collection.update(entry.id, {
                        [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: operationDigest,
                        [MEMORY_RETRACTED_PROPERTY]: true,
                        [MEMORY_RETRACTION_REASON_PROPERTY]: entry.explanation ?? 'wrong',
                    });
                } else {
                    const validTo = node.meta.validTo
                        ?? clampValidTo(invalidatedAt, node.meta.validFrom);
                    await collection.update(
                        entry.id,
                        {
                            [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: operationDigest,
                            ...(entry.explanation === undefined
                                ? {}
                                : {[MEMORY_INVALIDATED_REASON_PROPERTY]: entry.explanation}),
                        },
                        {validTo},
                    );
                }
                allInvalidationsReplayed = false;
                invalidated.push({entity: entity.name, id: entry.id});
            }
            const allCandidatesReplayed = writtenCandidates.length > 0
                && writtenCandidates.every(
                    (candidate) => applied.get(candidate.ref)?.replayed === true,
                );
            const replayedWholeWrite = evidenceOnlyRefs.size === 0
                && (writtenCandidates.length > 0 || invalidations.length > 0)
                && (writtenCandidates.length === 0 || allCandidatesReplayed)
                && (invalidations.length === 0 || allInvalidationsReplayed);
            const relations = replayedWholeWrite
                ? []
                : await this.applyCandidateRelations(
                    evidence.candidates,
                    evidence.applied,
                    context,
                    access.policy,
                    definitions,
                    transaction,
                    operationDigest,
                    'formation',
                );
            const finalApplied = await this.refreshFormationAuthorConfidence(
                retainedCandidates,
                evidence.applied,
                definitions,
                transaction,
            );
            const capturedChanges = this.history?.transactionChanges(transaction);
            const invalidatedKeys = new Set(invalidated.map((ref) => `${ref.entity}/${ref.id}`));
            const committedChanges: NonNullable<MemoryFormationJournalReceipt['changes']> = (capturedChanges ?? []).map((change) => ({
                entity: change.entity, id: change.id, snapshotId: change.snapshotId,
                action: invalidatedKeys.has(`${change.entity}/${change.id}`) || change.operation === 'deleted'
                    ? 'invalidated' : change.operation,
            }));
            const receipt: MemoryFormationJournalReceipt = Object.freeze({
                version: 2,
                entryCount: writtenCandidates.length,
                invalidatedCount: invalidated.length,
                blockedCount: blocked.length,
                changes: committedChanges,
                attributions: [...currentMemoryHistoryContext()?.attributions ?? []],
                historyStatus: capturedChanges == null ? 'unavailable'
                    : committedChanges.some((change) => change.snapshotId === null) ? 'partial' : 'available',
            });
            await transaction.nodes[MEMORY_FORMATION_JOURNAL_KIND].create(
                receipt,
                {id: memoryFormationJournalId(operationDigest)},
            );
            return Object.freeze({
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                entries: Object.freeze(writtenCandidates.map((candidate) => {
                    const saved = finalApplied.get(candidate.ref);
                    if (saved === undefined) {
                        throw new Error(`Memory candidate "${candidate.ref}" was not applied.`);
                    }
                    return saved.result;
                })),
                relations: Object.freeze(relations),
                invalidated: Object.freeze(invalidated),
                blocked: Object.freeze(blocked),
                receipt,
            });
        });
    }

    /**
     * Resolves a target named by an evidence-only NOOP without changing the
     * target itself. The same optimistic snapshot fence used for UPDATE and
     * INVALIDATE prevents evidence from being attached after reconciliation's
     * view has gone stale.
     */
    private async resolveFormationEvidenceTarget(input: Readonly<{
        entity: MemoryEntityDefinition;
        target: MemoryFormationExpectedNode;
        transaction: MemoryStoreTransaction;
    }>): Promise<MemoryStoreNode | null> {
        if (input.target.entity !== input.entity.name) return null;
        const node = await input.transaction.nodes[input.entity.name].getById(
            input.target.id,
            {temporalMode: 'includeEnded'},
        );
        if (
            node === null
            || node === undefined
            || !isCurrentKnowledge(node)
            || isExplicitlyForgotten(node)
            || !isFormationOwned(node)
            || !matchesFormationExpectedState(input.entity, node, input.target)
        ) return null;
        return node;
    }

    private async findFormationPersonIdentityTarget(input: Readonly<{
        candidate: MemoryCandidate;
        payload: Readonly<Record<string, unknown>>;
        registry: MemoryEvidenceRegistry;
        definitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
    }>): Promise<MemoryStoreNode | null> {
        if (input.candidate.entity !== 'Person') return null;
        const person = input.definitions.entities.get('Person');
        if (person === undefined) return null;
        const collection = input.transaction.nodes[person.name];
        const trustedLink = resolveTrustedPersonLink(input.candidate, input.registry);
        if (trustedLink !== null) {
            const canonical = await collection.find({
                where: (node) => node.key.eq(canonicalPersonKey(trustedLink.canonicalUserId))
                    .and(currentKnowledgePredicate(node)),
                limit: 1,
            });
            const canonicalNode = canonical.at(0);
            if (canonicalNode !== undefined) return canonicalNode;
            const key = input.payload.key;
            if (typeof key === 'string') {
                const confirmed = await collection.find({
                    where: (node) => node.key.eq(key).and(currentKnowledgePredicate(node)),
                    limit: 2,
                });
                if (confirmed.length === 1) return confirmed[0];
            }
        }

        const identifiers = personPayloadIdentifierTokens(
            input.payload,
            evidenceHandlePlatforms(input.candidate.evidenceRefs, input.registry),
        );
        if (identifiers.size === 0) return null;
        const nodes = await collection.find({
            where: currentKnowledgePredicate,
            limit: MEMORY_ENUMERATION_SCAN_CAP,
        });
        const storedIdentifiers = await this.personIdentifierTokensByNode(
            person,
            nodes,
            input.transaction,
        );
        const matches = nodes.filter((node) => {
            const tokens = storedIdentifiers.get(node.id);
            return tokens !== undefined && exactPersonIdentifiersMatch(identifiers, tokens);
        });
        return matches.length === 1 ? matches[0] : null;
    }

    private async personIdentifierTokensByNode(
        person: MemoryEntityDefinition,
        nodes: readonly MemoryStoreNode[],
        transaction: MemoryStoreTransaction,
    ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
        const edges: Readonly<Partial<Record<string, MemoryEdgeCollection>>> = transaction.edges;
        const collections: Readonly<Partial<Record<string, MemoryNodeCollection>>> =
            transaction.nodes;
        const evidencedBy = edges.evidencedBy;
        const messageSources = collections.MessageSource;
        if (evidencedBy === undefined || messageSources === undefined || nodes.length === 0) {
            return new Map(nodes.map((node) => [
                node.id,
                personPayloadIdentifierTokens(toPayload(person, node)),
            ]));
        }
        const now = Date.now();
        const edgeGroups = await evidencedBy.bulkFindFrom(
            nodes.map((node) => ({kind: person.name, id: node.id})),
            {limitPerInput: 64},
        );
        const messageIds = [...new Set(edgeGroups.flatMap((edges) => edges.flatMap((edge) => (
            edge.toKind === 'MessageSource' && isLiveMemoryRelationAssertion(edge, now)
                ? [edge.toId]
                : []
        ))))];
        const messages = await messageSources.getByIds(messageIds);
        const platformsByMessageId = new Map<string, string>();
        for (const [index, messageId] of messageIds.entries()) {
            const sourceType = messages[index]?.sourceType;
            if (typeof sourceType === 'string' && sourceType.trim().length > 0) {
                platformsByMessageId.set(messageId, sourceType);
            }
        }
        const result = new Map<string, ReadonlySet<string>>();
        for (const [index, node] of nodes.entries()) {
            const platforms = new Map<string, string>();
            for (const edge of edgeGroups[index] ?? []) {
                if (
                    edge.toKind !== 'MessageSource'
                    || !isLiveMemoryRelationAssertion(edge, now)
                ) continue;
                const platform = platformsByMessageId.get(edge.toId);
                if (platform === undefined) continue;
                const normalized = platform.normalize('NFKC').trim()
                    .toLocaleLowerCase('en-US');
                if (normalized.length > 0 && !platforms.has(normalized)) {
                    platforms.set(normalized, platform);
                }
            }
            result.set(
                node.id,
                personPayloadIdentifierTokens(
                    toPayload(person, node),
                    platforms.size === 1 ? [...platforms.values()] : [],
                ),
            );
        }
        return result;
    }

    /**
     * Whether writing this candidate would land on an entry automatic formation
     * is not allowed to touch.
     *
     * Two ways it can. An explicit `target` is an in-place rewrite of a named
     * entry. A candidate with no target still converges on an existing entry
     * when its kind declares an `identity` and the natural key is already
     * taken — `getOrCreateByConstraint` would update that row, and nothing in
     * the request would say so. Both are resolved against the same test: the
     * entry must carry `formation_auto`, and an entry written before the field
     * existed carries nothing and counts as foreign.
     */
    private async findFormationCollision(input: Readonly<{
        candidateRef: string;
        entity: MemoryEntityDefinition;
        payload: Readonly<Record<string, unknown>>;
        context: McpToolContext;
        target: MemoryFormationMutation | undefined;
        transaction: MemoryStoreTransaction;
        prepared: PreparedEmbedding | undefined;
        intent: MemoryEntryIntent;
        operationId: string;
        mutationReservations: Map<string, string>;
    }>): Promise<Readonly<{blocked: MemoryNodeRef}> | Readonly<{tombstoned: true}> | Readonly<{
        resolved: Readonly<{
            node: MemoryStoreNode;
            action: MemorySaveResult['action'];
            replayed: boolean;
        }> | null;
    }>> {
        const collection = input.transaction.nodes[input.entity.name];
        const reserve = (id: string): boolean => {
            const key = formationMutationKey(input.entity.name, id);
            const owner = `candidate:${input.candidateRef}`;
            const reserved = input.mutationReservations.get(key);
            if (reserved !== undefined && reserved !== owner) return false;
            input.mutationReservations.set(key, owner);
            return true;
        };
        const blocked = (id: string): Readonly<{blocked: MemoryNodeRef}> => ({
            blocked: {entity: input.entity.name, id},
        });
        if (
            input.target === undefined
            && await this.isContentTombstoned(input.entity, input.payload, input.transaction)
        ) return {tombstoned: true};
        if (input.target !== undefined) {
            if (input.target.entity !== input.entity.name) {
                return {blocked: {entity: input.target.entity, id: input.target.id}};
            }
            if (!reserve(input.target.id)) return blocked(input.target.id);
            const node = await collection.getById(
                input.target.id,
                {temporalMode: 'includeEnded'},
            );
            if (node === null || node === undefined) return blocked(input.target.id);
            if (hasFormationOperation(node, input.operationId)) {
                return {resolved: {node, action: 'updated', replayed: true}};
            }
            if (
                !isCurrentKnowledge(node)
                || isExplicitlyForgotten(node)
                || !isFormationOwned(node)
                || isAutomaticFormationReviewProtected(input.entity, node)
            ) return blocked(input.target.id);
            try {
                assertMemoryWritable(input.context, FORMATION_MEMORY_POLICY);
            } catch (error) {
                if (error instanceof MemoryAccessDeniedError) return blocked(input.target.id);
                throw error;
            }
            return matchesFormationExpectedState(input.entity, node, input.target)
                ? {resolved: null}
                : blocked(input.target.id);
        }
        const constraint = input.entity.identityConstraint;
        if (constraint === null) {
            const deterministicId = deterministicMemoryId(
                'node',
                input.operationId,
                input.candidateRef,
            );
            if (!reserve(deterministicId)) return blocked(deterministicId);
            const existing = await collection.getById(
                deterministicId,
                {temporalMode: 'includeEnded'},
            );
            if (existing === null || existing === undefined) return {resolved: null};
            return hasFormationOperation(existing, input.operationId)
                ? {resolved: {node: existing, action: 'updated', replayed: true}}
                : blocked(deterministicId);
        }
        const props = this.formationNodeProps(input);
        // Resolved through the uniqueness registry, not through `find`.
        //
        // `find` hides rows whose validity window has closed, and the uniqueness entry
        // outlives that window — so a `Preference` a person wrote and then forgot is
        // invisible here while `getOrCreateByConstraint` still lands squarely on it. The
        // scan would report `clear`, the write would overwrite the person's row, stamp it
        // `formation_auto`, and `reviveIfExpired` would reopen its window: the forgotten
        // fact comes back, rewritten, with its human provenance gone. That is both halves
        // of the rule automatic publication exists under, broken by a read filter.
        //
        // The create side receives the complete final row. A key lookup with only identity
        // props would materialize a source-less skeleton and then update it moments later,
        // producing a false `updated` action and an incomplete history snapshot.
        const resolved = await collection.getOrCreateByConstraint(
            constraint.name,
            props,
            {ifExists: 'return'},
        );
        if (!reserve(resolved.node.id)) return blocked(resolved.node.id);
        if (resolved.action === 'created') {
            return {resolved: {node: resolved.node, action: 'created', replayed: false}};
        }
        if (hasFormationOperation(resolved.node, input.operationId)) {
            return {resolved: {node: resolved.node, action: 'updated', replayed: true}};
        }
        if (isFormationOwned(resolved.node)
            && !isExplicitlyForgotten(resolved.node)
            && isDesiredFormationNode(input, resolved.node)) {
            const marked = await collection.update(resolved.node.id, {
                [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: input.operationId,
            });
            return {resolved: {node: marked, action: 'updated', replayed: false}};
        }
        return blocked(resolved.node.id);
    }

    private formationNodeProps(input: Readonly<{
        entity: MemoryEntityDefinition;
        payload: Readonly<Record<string, unknown>>;
        context: McpToolContext;
        prepared: PreparedEmbedding | undefined;
        intent: MemoryEntryIntent;
        operationId: string;
    }>): Readonly<Record<string, unknown>> {
        const intent = formationIntentForPayload(input.intent, input.payload);
        return {
            ...toNodeProps(input.entity, input.payload),
            ...this.embeddingProps(input.entity, input.payload, input.prepared),
            ...intentProps(intent),
            ...entrySystemProps(input.context, 'formation_auto'),
            [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: input.operationId,
        };
    }

    /**
     * The node half of a formation publication.
     *
     * It mirrors `applyCandidateNodes` but writes `formation_auto` and honours
     * an explicit target, which is what makes an `UPDATE` decision an update of
     * that exact entry rather than another convergence attempt through the
     * natural key.
     */
    private async applyFormationNodes(input: Readonly<{
        candidates: readonly MemoryCandidate[];
        targets: ReadonlyMap<string, MemoryFormationMutation>;
        context: McpToolContext;
        definitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
        operationDigest: string;
        prepared: ReadonlyMap<string, PreparedEmbedding>;
        intent: MemoryEntryIntent;
        candidateIntents: ReadonlyMap<string, MemoryEntryIntent>;
        preapplied: ReadonlyMap<string, AppliedMemoryCandidate>;
        effectiveAt?: string;
    }>): Promise<ReadonlyMap<string, AppliedMemoryCandidate>> {
        const applied = new Map<string, AppliedMemoryCandidate>();
        for (const candidate of input.candidates) {
            const entity = requireEntity(input.definitions.entities, candidate.entity);
            const payload = this.parsePayload(entity, candidate.data);
            const candidateIntent = formationIntentForPayload(
                input.candidateIntents.get(candidate.ref) ?? input.intent, payload,
            );
            const stated = intentProps(candidateIntent);
            const validFrom = formationValidFrom(entity.name, payload, candidateIntent);
            const embedding = this.embeddingProps(entity, payload, input.prepared.get(candidate.ref));
            const props = this.formationNodeProps({
                entity,
                payload,
                context: input.context,
                prepared: input.prepared.get(candidate.ref),
                intent: candidateIntent,
                operationId: input.operationDigest,
            });
            const collection = input.transaction.nodes[entity.name];
            const target = input.targets.get(candidate.ref);
            const preapplied = input.preapplied.get(candidate.ref);
            let node: MemoryStoreNode;
            let action: MemorySaveResult['action'];
            let scalarBase: MemoryNormalizedScalar | null = null;
            let scalarTargetSlotDigest: string | null | undefined;
            let priorSubjectDigest: string | undefined;
            if (preapplied !== undefined) {
                applied.set(candidate.ref, preapplied);
                continue;
            } else if (target !== undefined) {
                if (
                    candidate.scalar?.operation === 'increment'
                    && target.reason !== 'changed'
                ) {
                    throw new MemoryRequestError(
                        `Memory increment "${candidate.ref}" cannot use a retracted scalar base.`,
                'node_mutation',
                    );
                }
                const existing = await collection.getById(
                    target.id,
                    {temporalMode: 'includeEnded'},
                );
                if (existing === null || existing === undefined) {
                    throw new MemoryRequestError(
                        `Memory formation target "${entity.name}/${target.id}" does not exist.`,
                'node_mutation',
                    );
                }
                scalarBase = storedMemoryScalar(existing);
                if (entity.claim !== null) {
                    const about = (await input.transaction.edges.about.findFrom({kind: entity.name, id: existing.id}))
                        .filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()));
                    const subjectRefs = about.map((edge) => ({entity: edge.toKind, id: edge.toId}));
                    const only = subjectRefs.length === 1 ? subjectRefs[0] : undefined;
                    const onlyEntity = only === undefined ? undefined : input.definitions.entities.get(only.entity);
                    const onlyNode = only === undefined ? undefined
                        : await input.transaction.nodes[only.entity].getById(only.id);
                    const team = onlyEntity !== undefined && onlyNode !== null && onlyNode !== undefined
                        && isCanonicalTeamRootNode(onlyEntity, onlyNode, input.context.teamId);
                    priorSubjectDigest = canonicalClaimSubjectDigest(team ? {kind: 'team'} : {kind: 'refs', refs: subjectRefs});
                }
                const storedSlotDigest = existing[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
                scalarTargetSlotDigest = typeof storedSlotDigest === 'string'
                    ? storedSlotDigest
                    : null;
                const requiresSuccessor = entity.identityConstraint === null
                    || !identityUnchanged(entity, existing, payload);
                if (!requiresSuccessor) {
                    try {
                        node = await collection.update(target.id, props, {clearValidTo: true});
                        action = 'updated';
                    } catch (error) {
                        throw asMemoryRequestError(error, entity);
                    }
                } else {
                    const successorId = deterministicMemoryId(
                        'node',
                        input.operationDigest,
                        candidate.ref,
                        'successor',
                    );
                    try {
                        node = await collection.create(
                            props,
                            {
                                id: successorId,
                                ...(validFrom === undefined ? {} : {validFrom}),
                            },
                        );
                    } catch (error) {
                        throw asMemoryRequestError(error, entity);
                    }
                    action = 'created';
                    if (target.reason === 'wrong') {
                        await collection.update(target.id, {
                            [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: input.operationDigest,
                            [MEMORY_RETRACTED_PROPERTY]: true,
                            [MEMORY_RETRACTION_REASON_PROPERTY]: target.explanation ?? 'wrong',
                        });
                    } else {
                        const supersededAt = validFrom
                            ?? input.effectiveAt
                            ?? new Date().toISOString();
                        await collection.update(
                            target.id,
                            {
                                [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: input.operationDigest,
                                [MEMORY_SUPERSEDED_BY_PROPERTY]: node.id,
                                ...(target.explanation === undefined
                                    ? {}
                                    : {
                                        [MEMORY_INVALIDATED_REASON_PROPERTY]:
                                            target.explanation,
                                    }),
                            },
                            {validTo: clampValidTo(supersededAt, existing.meta.validFrom)},
                        );
                        await this.applyLifecycleRelation({
                            relationName: 'supersedes',
                            from: {entity: entity.name, id: node.id},
                            to: {entity: entity.name, id: target.id},
                            reason: 'changed',
                            definitions: input.definitions,
                            transaction: input.transaction,
                            operationDigest: input.operationDigest,
                        });
                    }
                    this.history?.recordCorrection(input.transaction, {entity: entity.name, id: target.id}, {entity: entity.name, id: node.id});
                }
            } else if (entity.identityConstraint !== null) {
                try {
                    const converged = await collection.getOrCreateByConstraint(
                        entity.identityConstraint.name,
                        props,
                        {ifExists: 'update'},
                    );
                    const revived = await reviveIfExpired(
                        collection,
                        converged.node,
                        converged.action,
                        {clearExplicitForget: false},
                    );
                    node = revived.node;
                    action = revived.action;
                } catch (error) {
                    throw asMemoryRequestError(error, entity);
                }
            } else {
                const deterministicId = deterministicMemoryId(
                    'node',
                    input.operationDigest,
                    candidate.ref,
                );
                const existing = await collection.getById(deterministicId);
                if (existing !== null && existing !== undefined) {
                    if (!isCurrentKnowledge(existing) || !isFormationOwned(existing)) {
                        throw new MemoryAccessDeniedError(
                            'A retried formation candidate resolved to an entry it does not own.',
                        );
                    }
                    assertMemoryWritable(input.context, FORMATION_MEMORY_POLICY);
                    node = await collection.update(deterministicId, {
                        ...toNodeProps(entity, payload),
                        ...embedding,
                        ...stated,
                    });
                    action = 'updated';
                } else {
                    const createOptions = {
                        id: deterministicId,
                        ...(validFrom === undefined ? {} : {validFrom}),
                    };
                    node = await collection.create(
                        props,
                        createOptions,
                    );
                    action = 'created';
                }
            }
            applied.set(candidate.ref, {
                entity,
                node,
                result: {...toMemoryNode(entity, node), action},
                createdForCandidate: action === 'created',
                ...(scalarBase === null ? {} : {scalarBase}),
                ...(scalarTargetSlotDigest === undefined
                    ? {}
                    : {scalarTargetSlotDigest}),
                ...(priorSubjectDigest === undefined ? {} : {priorSubjectDigest}),
            });
        }
        return applied;
    }

    private async correctionClaimEnvelope(
        entity: MemoryEntityDefinition,
        node: MemoryStoreNode,
        definitions: MemoryGraphDefinitions,
        store: MemoryStoreCollections,
    ): Promise<Readonly<{attribute?: string; subject?: MemoryClaimSubject}>> {
        if (entity.claim === null) return Object.freeze({});
        const attribute = node[MEMORY_CLAIM_ATTRIBUTE_PROPERTY];
        if (typeof attribute !== 'string' || attribute.trim().length === 0) {
            throw new MemoryRequestError(
                `Memory claim "${entity.name}/${node.id}" has no claim attribute.`,
            );
        }
        const relation = definitions.relations.get('about');
        if (relation === undefined) {
            throw new MemoryRequestError('The active memory graph has no about relation.');
        }
        const edges = await store.edges[relation.name].findFrom({id: node.id, kind: entity.name});
        const refs = edges
            .filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()))
            .map((edge): MemoryNodeRef => ({entity: edge.toKind, id: edge.toId}));
        if (refs.length === 0) {
            throw new MemoryRequestError(
                `Memory claim "${entity.name}/${node.id}" has no concrete subject.`,
            );
        }
        return Object.freeze({
            attribute,
            subject: Object.freeze({kind: 'refs' as const, refs: Object.freeze(refs)}),
        });
    }

    private async applyLifecycleRelation(input: Readonly<{
        relationName: string;
        from: MemoryNodeRef;
        to: MemoryNodeRef;
        reason: 'changed' | 'wrong';
        definitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
        operationDigest: string | null;
    }>): Promise<MemoryEdge> {
        const relation = input.definitions.relations.get(input.relationName);
        if (relation === undefined) {
            throw new MemoryRequestError(
                `The active memory graph has no ${input.relationName} relation.`,
            );
        }
        const payload = this.parseRelationPayload(relation, {
            status: 'asserted',
            reason: input.reason,
        });
        const digest = input.operationDigest ?? stableSha256({
            relation: relation.name,
            from: input.from,
            to: input.to,
            payload,
        });
        const id = deterministicMemoryId(
            'edge',
            digest,
            relation.name,
            input.from.entity,
            input.from.id,
            input.to.entity,
            input.to.id,
        );
        const collection = input.transaction.edges[relation.name];
        const existing = await collection.getById(id);
        const edge = existing === null || existing === undefined
            ? await collection.create(
                {id: input.from.id, kind: input.from.entity},
                {id: input.to.id, kind: input.to.entity},
                payload,
                {id},
            )
            : await collection.update(id, payload);
        return toMemoryEdge(relation, edge);
    }

    async correct(
        request: MemoryCorrectRequest,
        context: McpToolContext,
    ): Promise<MemoryCorrectResult> {
        context.signal?.throwIfAborted();
        const access = await this.teamGraph(context);
        const entity = requireEntity(access.entities, request.entity);
        const definitions = selectedDefinitions(access);
        const contract = compileMemoryCandidateContract(definitions, {evidenceReferences: true});
        if (request.subject !== undefined && entity.claim === null) {
            throw new MemoryRequestError('Only a claim can have its subject corrected.');
        }
        const candidateRef = 'corrected-entry';
        assertMemoryContentSafe({data: request.data, relations: request.relations ?? []});

        const preread = await access.store.nodes[entity.name].getById(request.id);
        const readable = requireCurrentWritableNode(
            preread,
            {entity: entity.name, id: request.id},
            context,
            access.policy,
        );
        assertExpectedMemoryVersion(readable, request.expectedVersion);
        assertNotPendingAutomaticFormationReviewMutation(entity, readable);
        assertNotCanonicalIdentityMutation(entity.name, readable);
        const prereadClaim = await this.correctionClaimEnvelope(
            entity,
            readable,
            definitions,
            access.store,
        );
        const preliminary = parseCandidateBatch(contract, {
            candidates: [{
                ref: candidateRef,
                entity: entity.name,
                data: {...toPayload(entity, readable), ...request.data},
                relations: request.relations ?? [],
                ...prereadClaim,
                ...(request.subject === undefined ? {} : {subject: request.subject}),
                ...(request.evidenceRefs === undefined ? {} : {evidenceRefs: request.evidenceRefs}),
            }],
        });
        assertNotReservedCanonicalIdentityPayload(
            entity.name,
            preliminary.candidates[0].data,
        );
        assertMemoryContentSafe(preliminary);
        const prepared = await this.prepareEmbeddings([{
            key: candidateRef,
            entity,
            payload: preliminary.candidates[0].data,
        }], {signal: context.signal, attribution: embeddingAttribution(context, 'write')});
        context.signal?.throwIfAborted();

        return access.store.transaction(async (transaction) => {
            const collection = transaction.nodes[entity.name];
            const existing = requireCurrentWritableNode(
                await collection.getById(request.id),
                {entity: entity.name, id: request.id},
                context,
                access.policy,
            );
            assertExpectedMemoryVersion(existing, request.expectedVersion);
            assertNotPendingAutomaticFormationReviewMutation(entity, existing);
            assertNotCanonicalIdentityMutation(entity.name, existing);
            const merged = {
                ...toPayload(entity, existing),
                ...request.data,
            };
            const claim = await this.correctionClaimEnvelope(
                entity,
                existing,
                definitions,
                transaction,
            );
            const batch = parseCandidateBatch(contract, {
                candidates: [{
                    ref: candidateRef,
                    entity: entity.name,
                    data: merged,
                    relations: request.relations ?? [],
                    ...claim,
                    ...(request.subject === undefined ? {} : {subject: request.subject}),
                    ...(request.evidenceRefs === undefined ? {} : {evidenceRefs: request.evidenceRefs}),
                }],
            });
            assertMemoryContentSafe(batch);
            const candidate = batch.candidates[0];
            assertNotReservedCanonicalIdentityPayload(entity.name, candidate.data);
            const intent = clampIntentImportance(
                parseIntent(request.intent),
                access.policy.maxImportance,
            );
            const props = {
                ...toNodeProps(entity, candidate.data),
                ...this.embeddingProps(entity, candidate.data, prepared.get(candidateRef)),
                ...successorIntentProps(existing, intent),
                ...entrySystemProps(context),
                [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: new Date().toISOString(),
            };
            const separateRevision = entity.identityConstraint === null
                || !identityUnchanged(entity, existing, candidate.data);
            const effectiveAt = request.reason === 'wrong'
                ? existing.meta.validFrom ?? existing.meta.createdAt
                : formationValidFrom(entity.name, candidate.data, intent)
                    ?? new Date().toISOString();
            const written = separateRevision
                ? await reviseEntry({
                    collection,
                    entity,
                    existing,
                    props,
                    payload: candidate.data,
                    reason: request.reason,
                    effectiveAt,
                })
                : {
                    node: await collection.update(request.id, props),
                    superseded: undefined,
                    retracted: undefined,
                };
            if (separateRevision) this.history?.recordCorrection(transaction,
                {entity: entity.name, id: existing.id}, {entity: entity.name, id: written.node.id});
            const result: MemorySaveResult = {
                ...toMemoryNode(entity, written.node),
                action: 'updated',
            };
            const preservedClaimSlotDigest = existing[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
            if (entity.claim !== null && typeof preservedClaimSlotDigest !== 'string') {
                throw new MemoryRequestError(
                    `Memory claim "${entity.name}/${existing.id}" has no claim slot digest.`,
                );
            }
            const applied = new Map<string, AppliedMemoryCandidate>([[candidateRef, {
                entity,
                node: written.node,
                result,
                createdForCandidate: separateRevision,
                ...(request.subject === undefined && typeof preservedClaimSlotDigest === 'string'
                    ? {preservedClaimSlotDigest}
                    : {}),
            }]]);
            const operationDigest = retryOperationDigest(
                context,
                contract,
                {
                    batch,
                    target: {entity: entity.name, id: request.id},
                    expectedVersion: request.expectedVersion,
                    reason: request.reason,
                },
            );
            const evidence = await this.materializeEvidence({
                    candidates: batch.candidates,
                    applied,
                    registry: context.memoryEvidenceRegistry ?? EMPTY_MEMORY_EVIDENCE_REGISTRY,
                    context,
                    definitions,
                    arbitrationDefinitions: access.activeDefinitions,
                    transaction,
                    claimWriteAuthority: 'memory_correct',
                });
            const relations = [...await this.applyCandidateRelations(
                evidence.candidates,
                evidence.applied,
                context,
                access.policy,
                definitions,
                transaction,
                operationDigest,
            )];
            const saved = evidence.applied.get(candidateRef);
            if (saved === undefined) {
                throw new Error('Corrected memory entry was not applied.');
            }
            if (written.superseded !== undefined) {
                if (written.node.id !== saved.node.id) {
                    await collection.update(
                        written.superseded.id,
                        {[MEMORY_SUPERSEDED_BY_PROPERTY]: saved.node.id},
                    );
                }
                relations.push(await this.applyLifecycleRelation({
                    relationName: 'supersedes',
                    from: {entity: entity.name, id: saved.node.id},
                    to: written.superseded,
                    reason: request.reason,
                    definitions,
                    transaction,
                    operationDigest,
                }));
            }
            return Object.freeze({
                memoryDefinitionDigest: contract.memoryDefinitionDigest,
                entry: toMemoryNode(entity, saved.node),
                relations: Object.freeze(relations),
                ...(written.superseded === undefined ? {} : {superseded: written.superseded}),
                ...(written.retracted === undefined ? {} : {retracted: written.retracted}),
            });
        });
    }

    /** Test-harness seed path; production writes use the semantic entry points above. */
    async #seedEntryForTest(
        request: MemorySaveRequest,
        context: McpToolContext,
    ): Promise<MemorySaveResult> {
        context.signal?.throwIfAborted();
        const {policy, entities, store} = await this.teamGraph(context);
        assertMemoryReadable(context, policy);
        assertMemoryWritable(context, policy);
        const entity = requireEntity(entities, request.entity);

        if (request.id !== undefined) {
            const id = request.id;
            assertMemoryContentSafe(id);
            const preread = await store.nodes[entity.name].getById(id);
            if (preread !== null && preread !== undefined) {
                const readable = requireCurrentWritableNode(
                    preread,
                    {entity: entity.name, id},
                    context,
                    policy,
                );
                assertNotPendingAutomaticFormationReviewMutation(entity, readable);
                assertNotCanonicalIdentityMutation(entity.name, readable);
            }
            const preliminary = this.parsePayload(entity, {
                ...(preread === null || preread === undefined
                    ? {}
                    : toPayload(entity, preread)),
                ...request.data,
            });
            assertNotReservedCanonicalIdentityPayload(entity.name, preliminary);
            assertMemoryContentSafe(preliminary);
            const prepared = await this.prepareEmbeddings([{
                key: 'entry',
                entity,
                payload: preliminary,
            }], {signal: context.signal, attribution: embeddingAttribution(context, 'write')});
            context.signal?.throwIfAborted();
            return store.transaction(async (transaction) => {
                const collection = transaction.nodes[entity.name];
                const found = await collection.getById(id);
                if (found === null || found === undefined) {
                    const payload = this.parsePayload(entity, request.data);
                    assertNotReservedCanonicalIdentityPayload(entity.name, payload);
                    assertMemoryContentSafe(payload);
                    const props = {
                        ...toNodeProps(entity, payload),
                        ...this.embeddingProps(entity, payload, prepared.get('entry')),
                        ...entrySystemProps(context),
                    };
                    try {
                        const node = await collection.create(props, {id});
                        return {...toMemoryNode(entity, node), action: 'created'};
                    } catch (error) {
                        throw asMemoryRequestError(error, entity);
                    }
                }
                const existing = requireCurrentWritableNode(
                    found,
                    {entity: entity.name, id},
                    context,
                    policy,
                );
                assertNotPendingAutomaticFormationReviewMutation(entity, existing);
                assertNotCanonicalIdentityMutation(entity.name, existing);
                const merged = this.parsePayload(entity, {
                    ...toPayload(entity, existing),
                    ...request.data,
                });
                assertNotReservedCanonicalIdentityPayload(entity.name, merged);
                assertMemoryContentSafe(merged);
                const node = await collection.update(id, {
                    ...toNodeProps(entity, merged),
                    ...this.embeddingProps(entity, merged, prepared.get('entry')),
                });
                return {...toMemoryNode(entity, node), action: 'updated'};
            });
        }
        const payload = this.parsePayload(entity, request.data);
        assertNotReservedCanonicalIdentityPayload(entity.name, payload);
        assertMemoryContentSafe(payload);
        const prepared = await this.prepareEmbeddings(
            [{key: 'entry', entity, payload}],
            {signal: context.signal, attribution: embeddingAttribution(context, 'write')},
        );
        context.signal?.throwIfAborted();
        const props = {
            ...toNodeProps(entity, payload),
            ...this.embeddingProps(entity, payload, prepared.get('entry')),
            ...entrySystemProps(context),
        };
        return store.transaction(async (transaction) => {
            const collection = transaction.nodes[entity.name];
            if (entity.identityConstraint === null) {
                const node = await collection.create(props);
                return {...toMemoryNode(entity, node), action: 'created'};
            }
            try {
                const result = await collection.getOrCreateByConstraint(
                    entity.identityConstraint.name,
                    props,
                    {ifExists: 'return'},
                );
                const guarded = result.action === 'created'
                    ? result
                    : await this.updateNaturalKeyCollision({
                        entity,
                        node: result.node,
                        props,
                        sourceKind: null,
                        context,
                        policy,
                        collection,
                    });
                const revived = 'suppressRelations' in guarded
                    && guarded.suppressRelations === true
                    ? guarded
                    : await reviveIfExpired(collection, guarded.node, guarded.action);
                return {...toMemoryNode(entity, revived.node), action: revived.action};
            } catch (error) {
                throw asMemoryRequestError(error, entity);
            }
        });
    }

    async #updateEntryForTest(
        request: MemoryUpdateRequest,
        context: McpToolContext,
    ): Promise<MemoryNode> {
        context.signal?.throwIfAborted();
        const {policy, entities, store} = await this.teamGraph(context);
        assertMemoryReadable(context, policy);
        const entity = requireEntity(entities, request.entity);
        const preread = requireCurrentWritableNode(
            await store.nodes[entity.name].getById(request.id),
            {entity: entity.name, id: request.id},
            context,
            policy,
        );
        assertNotPendingAutomaticFormationReviewMutation(entity, preread);
        assertNotCanonicalIdentityMutation(entity.name, preread);
        const preliminary = this.parsePayload(entity, {
            ...toPayload(entity, preread),
            ...request.data,
        });
        assertNotReservedCanonicalIdentityPayload(entity.name, preliminary);
        assertMemoryContentSafe(preliminary);
        const prepared = await this.prepareEmbeddings(
            [{key: 'entry', entity, payload: preliminary}],
            {signal: context.signal, attribution: embeddingAttribution(context, 'write')},
        );
        context.signal?.throwIfAborted();
        return store.transaction(async (transaction) => {
            const existing = requireCurrentWritableNode(
                await transaction.nodes[entity.name].getById(request.id),
                {entity: entity.name, id: request.id},
                context,
                policy,
            );
            assertNotPendingAutomaticFormationReviewMutation(entity, existing);
            assertNotCanonicalIdentityMutation(entity.name, existing);
            const merged = this.parsePayload(entity, {
                ...toPayload(entity, existing),
                ...request.data,
            });
            assertNotReservedCanonicalIdentityPayload(entity.name, merged);
            assertMemoryContentSafe(merged);
            const updated = await transaction.nodes[entity.name].update(request.id, {
                ...toNodeProps(entity, merged),
                ...this.embeddingProps(entity, merged, prepared.get('entry')),
            });
            return toMemoryNode(entity, updated);
        });
    }

    async get(
        request: Readonly<{entity: string; ids: readonly string[]}>,
        context: McpToolContext,
    ): Promise<readonly MemoryNode[]> {
        context.signal?.throwIfAborted();
        const {policy, entities, store} = await this.teamGraph(context);
        assertMemoryReadable(context, policy);
        const entity = requireEntity(entities, request.entity);
        const nodes = await store.nodes[entity.name].getByIds(request.ids);
        context.signal?.throwIfAborted();
        return nodes
            .filter((node): node is MemoryStoreNode => node !== null && node !== undefined)
            .filter((node) => this.isCurrentReadableKnowledge(node))
            .map((node) => toMemoryNode(entity, node));
    }

    async search(
        request: MemorySearchRequest,
        context: McpToolContext,
    ): Promise<readonly MemorySearchHit[]> {
        return this.searchWithPolicy(request, context, this.policyFor(context));
    }

    private async searchWithPolicy(
        request: MemorySearchRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
        options: Readonly<{
            allowQueryEmbedding?: boolean;
            modelVisibleOnly?: boolean;
            signal?: AbortSignal;
            accept?: (entity: MemoryEntityDefinition, node: MemoryStoreNode) => boolean;
            narrowWhere?: (accessor: MemoryNodeAccessor) => MemoryPredicate;
        }> = {},
    ): Promise<readonly MemorySearchHit[]> {
        const signal = options.signal ?? context.signal;
        signal?.throwIfAborted();
        const query = request.query ?? '';
        if (query.trim().length === 0) {
            throw new MemoryRequestError('Memory search requires a non-empty query.');
        }
        const {policy, entities: visible, store, vectorEnabled} = await this.teamGraphWithPolicy(
            context,
            policyOverride,
        );
        assertMemoryReadable(context, policy);
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const entities = resolveSearchEntities(visible, request.entities);
        const currentWhere = this.currentKnowledgeWhere(request, {entities});
        const narrowWhere = options.narrowWhere;
        const where = narrowWhere === undefined
            ? currentWhere
            : (accessor: MemoryNodeAccessor): MemoryPredicate =>
                currentWhere(accessor).and(narrowWhere(accessor));

        // Embedded once per recall and shared across kinds. Skipped entirely when
        // no selected kind declares a slot, so a recall restricted to lexical-only
        // entities never pays for a provider call.
        const queryVector = this.config.memoryVectorEnabled
                && options.allowQueryEmbedding !== false
                && isMemoryContentSafe(query)
                && vectorEnabled
                && entities.some((entity) => this.embeddingSlot(entity) !== null)
            ? (await this.embeddings.embedQuery(query, {signal, attribution: embeddingAttribution(context, 'recall')}))?.vector
            : undefined;
        signal?.throwIfAborted();

        const hits = await this.retrieval.search({
            store,
            entities,
            query,
            limit,
            where,
            ...(options.modelVisibleOnly === true
                ? {preLimitWhere: modelFacingMemoryReviewPredicate}
                : {}),
            accept: (entity, node) => this.isCurrentReadableKnowledge(node)
                && (options.modelVisibleOnly !== true
                    || isModelFacingMemoryStoreEntry(entity, node))
                && options.accept?.(entity, node) !== false,
            ...(queryVector === undefined ? {} : {queryVector}),
        });
        signal?.throwIfAborted();
        return hits;
    }

    /**
     * Enumerates the caller's readable entries without a query.
     *
     * Shares its `where` builder with `search`, which is the point: the answer
     * to "what do you remember about me" must be exactly the set a search could
     * have reached, never a wider one.
     */
    async list(
        request: MemoryListRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryNode[]> {
        return this.listWithPolicy(request, context, this.policyFor(context));
    }

    async listForWorkflow(
        request: MemoryListRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryNode[]> {
        return this.listWithPolicy(request, context, WORKFLOW_MEMORY_READ_POLICY);
    }

    async listForFormationSnapshots(
        request: MemoryListRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryFormationSnapshot[]> {
        const candidates = await this.listCandidatesWithPolicy(
            request,
            context,
            WORKFLOW_MEMORY_READ_POLICY,
        );
        return Object.freeze(candidates.map(({entity, node}) => ({
            entry: toMemoryNode(entity, node),
            revision: node.meta.version,
        })));
    }

    async findExistingSubjectRefsForFormation(
        refs: readonly MemoryNodeRef[],
        context: McpToolContext,
    ): Promise<readonly MemoryNodeRef[]> {
        context.signal?.throwIfAborted();
        if (refs.length === 0) return Object.freeze([]);
        const access = await this.teamGraphWithPolicy(context, WORKFLOW_MEMORY_READ_POLICY);
        assertMemoryReadable(context, access.policy);
        const byEntity = new Map<string, Set<string>>();
        for (const ref of refs) {
            const ids = byEntity.get(ref.entity) ?? new Set<string>();
            ids.add(ref.id);
            byEntity.set(ref.entity, ids);
        }
        const found: MemoryNodeRef[] = [];
        for (const [entityName, ids] of byEntity) {
            context.signal?.throwIfAborted();
            const entity = access.entities.get(entityName);
            if (entity === undefined || entity.model.visibility !== 'visible') continue;
            const nodes = await access.store.nodes[entity.name].getByIds([...ids]);
            for (const node of nodes) {
                if (node !== null && node !== undefined && this.isCurrentReadableKnowledge(node)) {
                    found.push({entity: entity.name, id: node.id});
                }
            }
        }
        return Object.freeze(found);
    }

    /**
     * Finds the bounded comparison set for automatic reconciliation.
     *
     * This is deliberately separate from user-facing recall. Reconciliation
     * needs the vector leg whenever the graph can execute it, even when the
     * interactive vector pass is disabled. It also needs a stronger identity
     * boundary than text search can provide: a claim is compared only with
     * entries whose live `about` targets are exactly the trusted subject that
     * the source registry resolves for it. Exact claim slots are included
     * before topical results so a paraphrase cannot hide the entry it updates.
     * Neither path records an access stamp.
     */
    async searchForFormationSnapshots(
        request: MemoryFormationRecallRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryFormationSnapshot[]> {
        context.signal?.throwIfAborted();
        if (request.claims.length === 0) return Object.freeze([]);
        const access = await this.teamGraphWithPolicy(context, WORKFLOW_MEMORY_READ_POLICY);
        assertMemoryReadable(context, access.policy);
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const permitted = new Map(
            resolveSearchEntities(access.entities, request.entities)
                .map((entity) => [entity.name, entity] as const),
        );
        const selectedClaims = request.claims.filter((claim) => permitted.has(claim.entity));
        if (selectedClaims.length === 0) return Object.freeze([]);
        const perClaimLimit = Math.min(
            limit,
            Math.max(4, Math.ceil(limit / selectedClaims.length)),
        );
        const recalled: MemoryFormationSnapshot[][] = [];
        const eligible = new Map<string, {candidateRefs: Set<string>; sameSlotCandidateRefs: Set<string>}>();

        for (const claim of selectedClaims) {
            context.signal?.throwIfAborted();
            const sourceEntity = permitted.get(claim.entity);
            if (sourceEntity === undefined) continue;
            const entities = formationComparisonEntities(sourceEntity, permitted);
            const subject = sourceEntity.claim === null
                ? null
                : await this.resolveFormationSubject(
                    claim.subject,
                    request.evidenceRegistry,
                    context,
                    access,
                );
            // A claim subject supplied by the model is never used as text. If
            // its opaque token cannot be resolved from trusted runtime state,
            // there is no safe existing-subject population to compare with.
            if (sourceEntity.claim !== null && subject === null) {
                recalled.push([]);
                continue;
            }

            const exact = subject === null || claim.attribute === undefined
                ? []
                : await this.formationSlotSnapshots(
                    subject,
                    claim.attribute,
                    entities,
                    access,
                    perClaimLimit,
                );
            const subjectKeys = subject === null
                ? null
                : await this.formationSubjectEntryKeys(
                    subject.refs,
                    new Set(entities.map((entity) => entity.name)),
                    access,
                    context.signal,
                );
            const query = memoryEmbeddingText(sourceEntity, claim.data);
            const topical = query === null || (subjectKeys !== null && subjectKeys.size === 0)
                ? []
                : await this.formationTopicalSnapshots({
                    query,
                    entities,
                    subjectKeys,
                    access,
                    limit: perClaimLimit,
                    signal: context.signal,
                    attribution: embeddingAttribution(context, 'formation'),
                });
            const snapshots = uniqueFormationSnapshots([...exact, ...topical], perClaimLimit);
            const slotDigest = subject === null || claim.attribute === undefined ? null
                : canonicalClaimSlotDigest({subjectDigest: subject.digest, attribute: claim.attribute});
            for (const snapshot of snapshots) {
                const key = memoryEntryKey(snapshot.entry.entity, snapshot.entry.id);
                const refs = eligible.get(key) ?? {candidateRefs: new Set<string>(), sameSlotCandidateRefs: new Set<string>()};
                refs.candidateRefs.add(claim.ref);
                if (slotDigest === null || snapshot.claimSlotDigest === slotDigest) {
                    refs.sameSlotCandidateRefs.add(claim.ref);
                }
                eligible.set(key, refs);
            }
            recalled.push(snapshots);
        }
        context.signal?.throwIfAborted();
        return roundRobinFormationSnapshots(recalled, limit).map((snapshot) => {
            const refs = eligible.get(memoryEntryKey(snapshot.entry.entity, snapshot.entry.id));
            return {...snapshot, candidateRefs: [...refs?.candidateRefs ?? []],
                sameSlotCandidateRefs: [...refs?.sameSlotCandidateRefs ?? []]};
        });
    }

    /**
     * Resolves automatic candidates covered by a live no-resurrection fence.
     *
     * The result contains candidate refs only. Tombstone rows stay inside the
     * engine and therefore cannot become reconciliation prompt material. The
     * transactional publication path repeats the same checks, so a forget that
     * races this read still wins.
     */
    async findFormationTombstonedCandidateRefs(
        request: MemoryFormationTombstoneRequest,
        context: McpToolContext,
    ): Promise<readonly string[]> {
        context.signal?.throwIfAborted();
        if (request.claims.length === 0) return Object.freeze([]);
        const access = await this.teamGraphWithPolicy(context, WORKFLOW_MEMORY_READ_POLICY);
        assertMemoryReadable(context, access.policy);
        const tombstones = access.store.nodes[MEMORY_TOMBSTONE_KIND];
        const suppressed: string[] = [];
        for (const claim of request.claims) {
            context.signal?.throwIfAborted();
            const entity = access.entities.get(claim.entity);
            if (entity === undefined) continue;
            const payload = this.parsePayload(entity, claim.data);
            if (await this.isContentTombstoned(entity, payload, access.store)) {
                suppressed.push(claim.ref);
                continue;
            }
            if (
                entity.claim === null
                || claim.attribute === undefined
                || claim.subject === undefined
            ) continue;
            const subjectDigest = claim.subject.kind === 'team'
                ? canonicalClaimSubjectDigest({kind: 'team'})
                : (await this.resolveFormationSubject(
                    claim.subject,
                    request.evidenceRegistry,
                    context,
                    access,
                ))?.digest;
            if (subjectDigest === undefined) continue;
            const slotDigest = canonicalClaimSlotDigest({
                subjectDigest,
                attribute: claim.attribute,
            });
            const keyDigest = this.tombstoneDigest(['slot', slotDigest]);
            const tombstone = await tombstones.getById(memoryTombstoneId(keyDigest));
            if (tombstone !== null && tombstone !== undefined) suppressed.push(claim.ref);
        }
        context.signal?.throwIfAborted();
        return Object.freeze(suppressed);
    }

    private async bindFormationSlotSources(input: Readonly<{
        candidates: readonly MemoryCandidate[];
        slotSources: Readonly<Record<string, MemoryFormationExpectedNode>>;
        evidenceRegistry: MemoryEvidenceRegistry;
        context: McpToolContext;
        definitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
    }>): Promise<readonly MemoryCandidate[]> {
        const slotSources = new Map(Object.entries(input.slotSources));
        const bound: MemoryCandidate[] = [];
        for (const candidate of input.candidates) {
            const source = slotSources.get(candidate.ref);
            if (source === undefined) {
                bound.push(candidate);
                continue;
            }
            const entity = requireEntity(input.definitions.entities, source.entity);
            const node = await input.transaction.nodes[entity.name].getById(source.id, {temporalMode: 'includeEnded'});
            if (node === null || node === undefined || !this.isCurrentReadableKnowledge(node)
                || isExplicitlyForgotten(node) || !isModelFacingMemoryStoreEntry(entity, node)
                || !matchesFormationExpectedState(entity, node, source)) {
                throw new MemoryRequestError('A formation slot source is missing, stale or unavailable.', 'claim_metadata');
            }
            const attribute = node[MEMORY_CLAIM_ATTRIBUTE_PROPERTY];
            const slotDigest = node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
            const subject = await this.resolveFormationSubject(candidate.subject, input.evidenceRegistry,
                input.context, {entities: input.definitions.entities, store: input.transaction});
            if (subject === null || typeof attribute !== 'string' || normalizeClaimAttribute(attribute).length === 0
                || canonicalClaimSlotDigest({subjectDigest: subject.digest, attribute}) !== slotDigest) {
                throw new MemoryRequestError('A formation slot source must match the trusted candidate subject.', 'claim_metadata');
            }
            const about = await input.transaction.edges.about.findFrom({kind: entity.name, id: node.id});
            const actualSubjects = new Set(about.filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()))
                .map((edge) => formationMutationKey(edge.toKind, edge.toId)));
            if (actualSubjects.size !== subject.refs.length
                || subject.refs.some((ref) => !actualSubjects.has(formationMutationKey(ref.entity, ref.id)))) {
                throw new MemoryRequestError('A formation slot source must retain the same live subject links.', 'claim_metadata');
            }
            bound.push({...candidate, attribute});
        }
        return bound;
    }

    private async resolveFormationSubject(
        subject: MemoryClaimSubject | undefined,
        registry: MemoryEvidenceRegistry | undefined,
        context: McpToolContext,
        access: FormationSubjectAccess,
    ): Promise<ResolvedFormationSubject | null> {
        if (subject === undefined) return null;
        if (subject.kind === 'team') {
            const teamId = context.teamId?.trim();
            if (!teamId) return null;
            const ref = await this.findCanonicalFormationTeamRoot(access, teamId);
            return ref === null
                ? null
                : {digest: canonicalClaimSubjectDigest({kind: 'team'}), refs: [ref]};
        }

        const refs: MemoryNodeRef[] = [];
        for (const requested of subject.refs) {
            let resolved: MemoryNodeRef | null;
            if (requested === 'current_user') {
                const userId = context.userId?.trim();
                resolved = !userId
                    ? null
                    : await this.findFormationSubject(
                        access,
                        'Person',
                        {key: canonicalPersonKey(userId)},
                    );
            } else if (typeof requested === 'string') {
                const author = formationEvidenceAuthor(registry, requested);
                resolved = author === null
                    ? null
                    : author.canonicalUserId === undefined
                        ? await this.findFormationSubject(access, 'PrincipalIdentity', {
                            platform: author.platform,
                            externalId: author.externalId,
                        })
                        : await this.findFormationSubject(access, 'Person', {
                            key: canonicalPersonKey(author.canonicalUserId),
                        });
            } else if ('candidateRef' in requested) {
                return null;
            } else {
                const entity = access.entities.get(requested.entity);
                if (entity === undefined) {
                    resolved = null;
                } else {
                    const node = await access.store.nodes[entity.name].getById(requested.id);
                    resolved = node === null
                        || node === undefined
                        || !this.isCurrentReadableKnowledge(node)
                        ? null
                        : {entity: entity.name, id: node.id};
                }
            }
            if (resolved === null) return null;
            refs.push(resolved);
        }
        const unique = uniqueNodeRefs(refs);
        if (unique.length === 0) return null;
        const teamId = context.teamId?.trim();
        const canonicalTeamRoot = unique.length === 1
            && unique[0]?.entity === 'Team'
            && teamId !== undefined
            && teamId.length > 0
            ? await this.findCanonicalFormationTeamRoot(access, teamId)
            : null;
        return {
            digest: canonicalTeamRoot?.id === unique[0]?.id
                ? canonicalClaimSubjectDigest({kind: 'team'})
                : canonicalClaimSubjectDigest({kind: 'refs', refs: unique}),
            refs: unique,
        };
    }

    private async findCanonicalFormationTeamRoot(
        access: FormationSubjectAccess,
        teamId: string,
    ): Promise<MemoryNodeRef | null> {
        const entity = access.entities.get('Team');
        if (entity === undefined) return null;
        const nodes = await access.store.nodes[entity.name].find({
            where: (node) => node.key.eq(canonicalTeamKey(teamId))
                .and(currentKnowledgePredicate(node)),
            limit: 2,
        });
        const node = nodes.at(0);
        return nodes.length === 1
            && node !== undefined
            && this.isCurrentReadableKnowledge(node)
            && isCanonicalTeamRootNode(entity, node, teamId)
            ? {entity: entity.name, id: node.id}
            : null;
    }

    private async findFormationSubject(
        access: FormationSubjectAccess,
        entityName: string,
        fields: Readonly<Record<string, string>>,
    ): Promise<MemoryNodeRef | null> {
        const entity = access.entities.get(entityName);
        const entries = Object.entries(fields);
        if (entity === undefined || entries.length === 0) return null;
        const where = (node: MemoryNodeAccessor): MemoryPredicate => {
            const predicates = entries.map(([field, value]) => {
                const stored = entity.propertyAliases.get(field) ?? field;
                return node[stored].eq(value);
            });
            let predicate = predicates[0];
            for (const next of predicates.slice(1)) predicate = predicate.and(next);
            return predicate.and(currentKnowledgePredicate(node));
        };
        const nodes = await access.store.nodes[entity.name].find({where, limit: 1});
        if (nodes.length === 0) return null;
        const node = nodes[0];
        return !this.isCurrentReadableKnowledge(node)
            ? null
            : {entity: entity.name, id: node.id};
    }

    private async formationSlotSnapshots(
        subject: ResolvedFormationSubject,
        attribute: string,
        entities: readonly MemoryEntityDefinition[],
        access: FormationReadAccess,
        limit: number,
    ): Promise<readonly MemoryFormationSnapshot[]> {
        const slotDigest = canonicalClaimSlotDigest({
            subjectDigest: subject.digest,
            attribute,
        });
        const whereCurrent = this.currentKnowledgeWhere({});
        const found: Array<Readonly<{
            entity: MemoryEntityDefinition;
            node: MemoryStoreNode;
        }>> = [];
        for (const entity of entities) {
            if (entity.claim === null) continue;
            const nodes = await access.store.nodes[entity.name].find({
                where: (node) => node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]
                    .eq(slotDigest)
                    .and(whereCurrent(node)),
                limit,
            });
            for (const node of nodes) {
                if (this.isCurrentReadableKnowledge(node)) found.push({entity, node});
            }
        }
        return Object.freeze(
            found
                .sort((left, right) => right.node.meta.updatedAt.localeCompare(
                    left.node.meta.updatedAt,
                ) || left.entity.name.localeCompare(right.entity.name)
                    || left.node.id.localeCompare(right.node.id))
                .slice(0, limit)
                .map(({entity, node}) => formationSnapshot(entity, node)),
        );
    }

    private async formationSubjectEntryKeys(
        subjects: readonly MemoryNodeRef[],
        entityNames: ReadonlySet<string>,
        access: FormationReadAccess,
        signal?: AbortSignal,
    ): Promise<ReadonlySet<string>> {
        const about = access.relations.get('about');
        if (about === undefined || subjects.length === 0) return new Set();
        const collection = access.store.edges[about.name];
        const now = Date.now();
        const subjectEndpoints = subjects.map(({entity, id}) => ({kind: entity, id}));
        const incomingFirstPages = await collection.bulkFindTo(subjectEndpoints, {
            limitPerInput: MEMORY_FORMATION_SUBJECT_EDGE_PAGE_SIZE,
        });
        let intersection: Set<string> | null = null;
        for (const [index, subject] of subjects.entries()) {
            const keys = new Set<string>();
            const edges = await this.completeFormationAboutEdgeScan({
                collection,
                endpoint: {to: {kind: subject.entity, id: subject.id}},
                firstPage: incomingFirstPages[index] ?? [],
                now,
                signal,
            });
            for (const edge of edges) {
                if (entityNames.has(edge.fromKind)) {
                    keys.add(memoryEntryKey(edge.fromKind, edge.fromId));
                }
            }
            const current: ReadonlySet<string> | null = intersection;
            intersection = current === null
                ? keys
                : new Set<string>([...current].filter((key: string) => keys.has(key)));
        }
        if (intersection === null || intersection.size === 0) return new Set();

        const candidates = [...intersection]
            .sort()
            .map(parseMemoryEntryKey);
        const candidateEndpoints = candidates.map(({entity, id}) => ({kind: entity, id}));
        const outgoingFirstPages = await collection.bulkFindFrom(candidateEndpoints, {
            limitPerInput: MEMORY_FORMATION_SUBJECT_EDGE_PAGE_SIZE,
        });
        const expected = nodeRefSignature(subjects);
        const exact = new Set<string>();
        for (const [index, candidate] of candidates.entries()) {
            const edges = await this.completeFormationAboutEdgeScan({
                collection,
                endpoint: {from: {kind: candidate.entity, id: candidate.id}},
                firstPage: outgoingFirstPages[index] ?? [],
                now,
                signal,
            });
            const actual = nodeRefSignature(edges
                .map((edge) => ({entity: edge.toKind, id: edge.toId})));
            if (actual === expected) {
                exact.add(memoryEntryKey(candidate.entity, candidate.id));
            }
        }
        return exact;
    }

    private async completeFormationAboutEdgeScan(input: Readonly<{
        collection: MemoryEdgeCollection;
        endpoint:
            | Readonly<{
                from: Readonly<{kind: string; id: string}>;
                to?: never;
            }>
            | Readonly<{
                from?: never;
                to: Readonly<{kind: string; id: string}>;
            }>;
        firstPage: readonly MemoryStoreEdge[];
        now: number;
        signal?: AbortSignal;
    }>): Promise<readonly MemoryStoreEdge[]> {
        const edges = [...input.firstPage];
        let scanned = edges.length;
        while (
            scanned > 0
            && scanned % MEMORY_FORMATION_SUBJECT_EDGE_PAGE_SIZE === 0
        ) {
            input.signal?.throwIfAborted();
            const pageLimit = Math.min(
                MEMORY_FORMATION_SUBJECT_EDGE_PAGE_SIZE,
                MEMORY_FORMATION_SUBJECT_EDGE_SCAN_CAP + 1 - scanned,
            );
            const page = await input.collection.find({
                ...input.endpoint,
                limit: pageLimit,
                offset: scanned,
            });
            scanned += page.length;
            edges.push(...page);
            if (page.length < pageLimit) break;
        }
        if (scanned > MEMORY_FORMATION_SUBJECT_EDGE_SCAN_CAP) {
            throw new MemoryRequestError(
                'Memory formation subject comparison exceeds the safe '
                + `about-edge scan limit of ${String(
                    MEMORY_FORMATION_SUBJECT_EDGE_SCAN_CAP,
                )}.`,
            );
        }
        return Object.freeze(
            edges.filter((edge) => isLiveMemoryRelationAssertion(edge, input.now)),
        );
    }

    private async formationTopicalSnapshots(input: Readonly<{
        query: string;
        entities: readonly MemoryEntityDefinition[];
        subjectKeys: ReadonlySet<string> | null;
        access: FormationReadAccess;
        limit: number;
        signal?: AbortSignal;
        attribution?: EmbeddingUsageAttribution;
    }>): Promise<readonly MemoryFormationSnapshot[]> {
        let queryVector: readonly number[] | undefined;
        if (
            input.access.vectorEnabled
            && isMemoryContentSafe(input.query)
            && input.entities.some((entity) => this.embeddingSlot(entity) !== null)
        ) {
            try {
                queryVector = (await this.embeddings.embedQuery(
                    input.query,
                    {signal: input.signal, attribution: input.attribution},
                ))?.vector;
            } catch (error) {
                input.signal?.throwIfAborted();
                this.logger.warn(
                    'Memory formation query embedding failed; reconciliation is using FTS only: '
                    + (error instanceof Error ? error.message : String(error)),
                );
            }
            input.signal?.throwIfAborted();
        }
        const whereCurrent = this.currentKnowledgeWhere({});
        const allowedIds = input.subjectKeys === null
            ? null
            : [...input.subjectKeys].map((key) => parseMemoryEntryKey(key).id);
        const hits = await this.retrieval.search({
            store: input.access.store,
            entities: input.entities,
            query: input.query,
            limit: input.limit,
            where: allowedIds === null
                ? whereCurrent
                : (node) => whereCurrent(node).and(node.id.in(allowedIds)),
            accept: (entity, node) => this.isCurrentReadableKnowledge(node)
                && (input.subjectKeys === null
                    || input.subjectKeys.has(memoryEntryKey(entity.name, node.id))),
            ...(queryVector === undefined ? {} : {queryVector}),
        });
        const snapshots: MemoryFormationSnapshot[] = [];
        for (const hit of hits) {
            input.signal?.throwIfAborted();
            const entity = input.entities.find(({name}) => name === hit.entity);
            if (entity === undefined) continue;
            const node = await input.access.store.nodes[entity.name].getById(hit.id);
            if (node === null || node === undefined || node.meta.version !== hit.version
                || !this.isCurrentReadableKnowledge(node)) continue;
            snapshots.push(formationSnapshot(entity, node));
        }
        return Object.freeze(snapshots);
    }

    /**
     * The entries that go into every turn's standing-memory block.
     *
     * A named use case rather than two options on `list`, because it needs both of them and
     * they are wrong for every other caller. It orders by importance, since the block is
     * clamped by bytes and the renderer drops the tail: ordering by recency first would let
     * a week-old low-value note evict the standing rule the block exists to carry. Passive
     * prompt preparation does not count as an explicit memory access.
     */
    async listForStandingContext(
        request: MemoryStandingPromptContextRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryNode[]> {
        context.signal?.throwIfAborted();
        const access = await this.teamGraphWithPolicy(context, this.policyFor(context));
        assertMemoryReadable(context, access.policy);
        const entries = await this.standingContext.find({
            store: access.store,
            entities: access.entities,
            relations: access.relations,
            requestedEntities: request.entities,
            teamId: access.teamId,
            userId: context.userId,
            activeSubjects: request.activeSubjects ?? request.activeProjects,
            limit: resolveLimit(request.limit, this.config.memorySearchMaxResults),
            detail: request.detail ?? 'summary',
            signal: context.signal,
            isReadable: (node) => this.isCurrentReadableKnowledge(node),
        });
        context.signal?.throwIfAborted();
        return Object.freeze(entries);
    }

    private async listWithPolicy(
        request: MemoryListRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
        order: 'recency' | 'importance' = 'recency',
    ): Promise<readonly MemoryNode[]> {
        return Object.freeze(
            (await this.listCandidatesWithPolicy(request, context, policyOverride, order))
                .map((candidate) => toMemoryNode(candidate.entity, candidate.node)),
        );
    }

    private async listCandidatesWithPolicy(
        request: MemoryListRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
        order: 'recency' | 'importance' = 'recency',
        accept?: (candidate: MemoryAsOfCandidate) => boolean,
    ): Promise<readonly MemoryAsOfCandidate[]> {
        context.signal?.throwIfAborted();
        const includeEnded = request.temporalMode === 'includeEnded';
        if (includeEnded && (request.validAt !== undefined || request.asOf !== undefined)) {
            throw new MemoryRequestError('Ended memory enumeration cannot be combined with validAt or asOf.');
        }
        const {policy, entities: visible, store, historyEnabled} = await this.teamGraphWithPolicy(
            context,
            policyOverride,
        );
        assertMemoryReadable(context, policy);
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const entities = resolveSearchEntities(visible, request.entities);
        const filter = resolveFilter(request, entities);
        let found: readonly MemoryAsOfCandidate[];
        if (request.asOf !== undefined) {
            if (!historyEnabled) throw new MemoryHistoryUnavailableError();
            let checkpoint: ReturnType<typeof asRecordedInstant>;
            try {
                checkpoint = asRecordedInstant(request.asOf);
            } catch {
                throw new MemoryRequestError(
                    `Memory list asOf "${request.asOf}" is not a valid recorded checkpoint.`,
                );
            }
            if (request.validAt !== undefined && !Number.isFinite(Date.parse(request.validAt))) {
                throw new MemoryRequestError(
                    `Memory list validAt "${request.validAt}" is not a valid ISO instant.`,
                );
            }
            const reader = request.validAt === undefined
                ? store.asOfRecorded(checkpoint)
                : store.asOf(request.validAt).asOfRecorded(checkpoint);
            found = (await this.enumerateRecorded({reader, entities}))
                .filter(({node}) => isHistoricalKnowledge(node)
                    && Object.entries(filter).every(([field, value]) => node[field] === value));
        } else {
            if (request.validAt !== undefined && !Number.isFinite(Date.parse(request.validAt))) {
                throw new MemoryRequestError(
                    `Memory list validAt "${request.validAt}" is not a valid ISO instant.`,
                );
            }
            found = await this.enumerate({
                reader: request.validAt === undefined ? store : store.asOf(request.validAt),
                entities,
                ...(includeEnded ? {temporalMode: 'includeEnded'} : {}),
                where: this.currentKnowledgeWhere(request, {
                    pinned: request.validAt !== undefined || includeEnded,
                    entities,
                }),
            });
        }
        context.signal?.throwIfAborted();
        const byRecency = (left: MemoryAsOfCandidate, right: MemoryAsOfCandidate): number =>
            right.node.meta.updatedAt.localeCompare(left.node.meta.updatedAt)
            || left.entity.name.localeCompare(right.entity.name)
            || left.node.id.localeCompare(right.node.id);
        const historical = request.asOf !== undefined || request.validAt !== undefined || includeEnded;
        const readable = !historical
            ? found.filter(({node}) => this.isCurrentReadableKnowledge(node))
            : found;
        const accepted = accept === undefined ? readable : readable.filter(accept);
        return Object.freeze(
            [...accepted]
                .sort((left, right) => (order === 'recency'
                    ? byRecency(left, right)
                    : entryImportance(right.node) - entryImportance(left.node) || byRecency(left, right)))
                .slice(0, limit),
        );
    }

    /**
     * The current-knowledge predicate for one read request.
     *
     * Extracted so `search`, `list` and the as-of scan cannot drift: a filter
     * that narrows one of them and not the others would produce inconsistent reads
     * that no single call site looks wrong enough to reveal. `resolveFilter`
     * runs eagerly rather than inside the closure, so an inadmissible filter
     * fails the request instead of failing per kind inside the engine.
     */
    private currentKnowledgeWhere(
        request: MemoryFilteredRequest,
        options: Readonly<{pinned?: boolean; entities?: readonly MemoryEntityDefinition[]}> = {},
    ): (accessor: MemoryNodeAccessor) => MemoryPredicate {
        const filter = resolveFilter(request, options.entities);
        const cutoff = new Date(Date.now() - this.liveObservationTtlMs()).toISOString();
        return (accessor: MemoryNodeAccessor): MemoryPredicate => {
            const current = options.pinned === true ? currentKnowledgePredicate(accessor, true)
                : currentReadableKnowledgePredicate(accessor, cutoff);
            return Object.entries(filter).reduce((predicate, [field, value]) =>
                predicate.and(accessor[field].eq(value)), current);
        };
    }

    private isCurrentReadableKnowledge(node: MemoryStoreNode): boolean {
        return isCurrentReadableKnowledge(
            node,
            Date.now(),
            this.liveObservationTtlMs(),
        );
    }

    private liveObservationTtlMs(): number {
        const configured = this.config.memoryRetentionLiveObservationTtlMs;
        return Number.isFinite(configured) && configured > 0
            ? configured
            : DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS;
    }

    /**
     * Per-kind `find` under one predicate, live or at a pinned coordinate.
     *
     * Pages rather than passing the caller's limit straight through, because the store
     * emits no `ORDER BY` once a `where` is present: the no-predicate path sorts
     * `createdAt DESC`, the predicate path returns whatever the plan yields, which is
     * insertion order today and is not promised. Asking it for `limit` rows therefore
     * returns an arbitrary window, and sorting *that* afterwards produces the newest of
     * an arbitrary window rather than the newest overall — a caller reading the 25 most
     * recent entries would get the 25 oldest, sorted. Formation reconciliation compares
     * new candidates against exactly that set, so the defect showed up as an automatic
     * writer that could never see what it wrote last week and duplicated it instead.
     *
     * So a bounded, paged prefix is read and the caller orders it under one scan budget for
     * the whole call. Results are exact while the visible set fits that budget; beyond it,
     * enumeration is deliberately best-effort. The budget is shared round-robin across
     * kinds rather than granted to each: a per-kind cap reads `cap x kinds` rows to answer a request for
     * twenty-five, and starves nothing only because it bounds nothing.
     */
    private async enumerate(input: Readonly<{
        reader: MemoryStoreView | MemoryStore;
        temporalMode?: 'includeEnded';
        entities: readonly MemoryEntityDefinition[];
        where: (accessor: MemoryNodeAccessor) => MemoryPredicate;
        entityWhere?: (
            entity: MemoryEntityDefinition,
            accessor: MemoryNodeAccessor,
        ) => MemoryPredicate;
    }>): Promise<readonly MemoryAsOfCandidate[]> {
        const collected: MemoryAsOfCandidate[] = [];
        const offsets = new Map<string, number>();
        const pending = [...input.entities];
        let budget = MEMORY_ENUMERATION_SCAN_CAP;
        while (pending.length > 0 && budget > 0) {
            // Allocate one equal slice to every still-live kind before starting
            // another round. Giving the fixed 50-row page to kinds in catalogue
            // order lets the first ten consume the 500-row cap and makes every
            // later kind permanently invisible to list/formation reconciliation.
            const pageSize = Math.min(
                MEMORY_ENUMERATION_PAGE_SIZE,
                Math.floor(budget / pending.length),
            );
            if (pageSize < 1) break;
            for (const entity of [...pending]) {
                const offset = offsets.get(entity.name) ?? 0;
                const entityWhere = input.entityWhere;
                const page = await input.reader.nodes[entity.name].find({
                    where: entityWhere === undefined
                        ? input.where
                        : (accessor) => input.where(accessor).and(
                            entityWhere(entity, accessor),
                        ),
                    limit: pageSize,
                    offset,
                }, input.temporalMode === undefined ? undefined : {temporalMode: input.temporalMode});
                for (const node of page) collected.push({entity, node});
                budget -= page.length;
                offsets.set(entity.name, offset + page.length);
                // A short page is this kind exhausted; drop it and leave the budget to the rest.
                if (page.length < pageSize) {
                    const index = pending.indexOf(entity);
                    if (index >= 0) pending.splice(index, 1);
                }
            }
        }
        return collected;
    }

    private async enumerateRecorded(input: Readonly<{
        reader: MemoryStoreRecordedView;
        entities: readonly MemoryEntityDefinition[];
        accept?: (candidate: MemoryAsOfCandidate) => boolean;
    }>): Promise<readonly MemoryAsOfCandidate[]> {
        const collected: MemoryAsOfCandidate[] = [];
        const cursors = new Map<string, string>();
        const pending = [...input.entities];
        let budget = MEMORY_ENUMERATION_SCAN_CAP;
        while (pending.length > 0 && budget > 0) {
            const pageSize = Math.min(
                MEMORY_ENUMERATION_PAGE_SIZE,
                Math.floor(budget / pending.length),
            );
            if (pageSize < 1) break;
            for (const entity of [...pending]) {
                const after = cursors.get(entity.name);
                const page = await input.reader.nodes[entity.name].scan({
                    limit: pageSize,
                    ...(after === undefined ? {} : {after}),
                });
                const accepted = page.data
                    .map((node): MemoryAsOfCandidate => ({entity, node}))
                    .filter((candidate) => input.accept?.(candidate) !== false);
                collected.push(...accepted);
                budget -= accepted.length;
                if (!page.hasNextPage || page.nextCursor === undefined) {
                    const index = pending.indexOf(entity);
                    if (index >= 0) pending.splice(index, 1);
                } else {
                    cursors.set(entity.name, page.nextCursor);
                }
            }
        }
        return collected;
    }

    async #linkEntriesForTest(
        request: MemoryLinkRequest,
        context: McpToolContext,
    ): Promise<MemoryEdge> {
        context.signal?.throwIfAborted();
        const {policy, entities, relations, store} = await this.teamGraph(context);
        assertMemoryWritable(context, policy);
        const relation = relations.get(request.relation);
        if (relation === undefined) {
            throw new MemoryRequestError(
                `Unknown memory relation "${request.relation}". `
                + `Known relations: ${[...relations.keys()].join(', ') || 'none'}.`,
            );
        }
        assertMemoryContentSafe({from: request.from, to: request.to});
        const payload = this.parseRelationPayload(relation, request.data ?? {});
        assertMemoryContentSafe(payload);
        context.signal?.throwIfAborted();
        return store.transaction(async (transaction) => {
            const from = await this.requireReadableNode(
                entities,
                request.from,
                context,
                policy,
                transaction,
            );
            const to = await this.requireReadableNode(
                entities,
                request.to,
                context,
                policy,
                transaction,
            );
            const edge = await transaction.edges[relation.name].create(
                {id: from.id, kind: request.from.entity},
                {id: to.id, kind: request.to.entity},
                payload,
            );
            return toMemoryEdge(relation, edge);
        });
    }

    async neighbors(
        request: MemoryNeighborsRequest,
        context: McpToolContext,
    ): Promise<readonly MemoryNeighbor[]> {
        return this.neighborsWithPolicy(request, context, this.policyFor(context));
    }

    private async neighborsWithPolicy(
        request: MemoryNeighborsRequest,
        context: McpToolContext,
        policyOverride: MemoryAccessPolicy,
    ): Promise<readonly MemoryNeighbor[]> {
        context.signal?.throwIfAborted();
        const {policy, entities, relations: visible, store} = await this.teamGraphWithPolicy(
            context,
            policyOverride,
        );
        const entity = requireEntity(entities, request.entity);
        const origin = await this.requireReadableNode(
            entities,
            {entity: entity.name, id: request.id},
            context,
            policy,
            store,
        );
        const limit = resolveLimit(request.limit, this.config.memorySearchMaxResults);
        const direction = request.direction ?? 'both';
        const relations = request.relations === undefined
            ? [...visible.values()]
            : request.relations.map((name) => {
                const relation = visible.get(name);
                if (relation === undefined) {
                    throw new MemoryRequestError(`Unknown memory relation "${name}".`);
                }
                return relation;
            });

        const ref = {id: origin.id, kind: entity.name};
        const neighbors: MemoryNeighbor[] = [];
        const now = Date.now();
        for (const relation of relations) {
            context.signal?.throwIfAborted();
            const collection = store.edges[relation.name];
            if (direction !== 'in') {
                for (const edge of await collection.findFrom(ref)) {
                    if (!isLiveMemoryRelationAssertion(edge, now)) continue;
                    const node = await this.loadNeighbor(
                        entities,
                        {id: edge.toId, kind: edge.toKind},
                        context,
                        policy,
                        store,
                    );
                    if (node !== null) neighbors.push({relation: relation.name, direction: 'out', node,
                        ...(relation.name === 'evidencedBy'
                            ? {evidenceStatus: memoryEvidenceStatus(toMemoryNode(entity, origin), edge), data: toMemoryEdge(relation, edge).data} : {})});
                }
            }
            if (direction !== 'out') {
                for (const edge of await collection.findTo(ref)) {
                    if (!isLiveMemoryRelationAssertion(edge, now)) continue;
                    const node = await this.loadNeighbor(
                        entities,
                        {id: edge.fromId, kind: edge.fromKind},
                        context,
                        policy,
                        store,
                    );
                    if (node !== null) neighbors.push({relation: relation.name, direction: 'in', node,
                        ...(relation.name === 'evidencedBy' ? {evidenceStatus: memoryEvidenceStatus(node, edge), data: toMemoryEdge(relation, edge).data} : {})});
                }
            }
            if (neighbors.length >= limit) break;
        }
        return Object.freeze(neighbors.slice(0, limit));
    }

    /**
     * Forgetting, in two shapes.
     *
     * The default, `invalidate`, closes the entry's validity window. The row
     * survives, so nothing that pointed at it dangles and an `asOf` read still
     * shows what memory held before — but every live read drops it: `find`,
     * `getById` and `search.fulltext` all exclude an expired row on their own,
     * with no predicate of ours involved.
     *
     * `erase` hard-deletes the active row, its edges, uniqueness entry and
     * embeddings, and frees the natural key. Recorded history and external
     * backups are separate stores and are deliberately not described as purged
     * by this operation.
     */
    async forget(
        request: MemoryForgetRequest,
        context: McpToolContext,
    ): Promise<MemoryForgetResult> {
        context.signal?.throwIfAborted();
        if (request.reason !== undefined) assertMemoryContentSafe(request.reason);
        const {policy, entities, store} = await this.teamGraph(context);
        assertMemoryForgettable(context, policy);
        const entity = requireEntity(entities, request.entity);
        const mode: MemoryForgetMode = request.mode ?? 'invalidate';
        context.signal?.throwIfAborted();
        return store.transaction(async (transaction) => {
            const node = await this.requireReadableNode(
                entities,
                {entity: entity.name, id: request.id},
                context,
                policy,
                transaction,
            );
            const administrator = administratorMemoryContext(context);
            const expectedVersion = administrator?.expectedVersion;
            if (expectedVersion !== undefined) assertExpectedMemoryVersion(node, expectedVersion);
            assertNotPendingAutomaticFormationReviewMutation(entity, node);
            assertNotCanonicalIdentityMutation(entity.name, node);
            await this.writeForgetTombstones(entity, node, transaction);
            if (mode === 'erase') {
                await transaction.nodes[entity.name].hardDelete(request.id);
                return Object.freeze({
                    entity: entity.name,
                    id: request.id,
                    forgotten: true as const,
                    mode,
                    validTo: null,
                });
            }

            const validTo = clampValidTo(new Date().toISOString(), node.meta.validFrom);
            await transaction.nodes[entity.name].update(
                request.id,
                {
                    [MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY]: true,
                    ...(administrator === undefined ? {} : {
                        sproutAdministratorActorId: administrator.actorUserId,
                        sproutAdministratorAuditId: administrator.auditId,
                    }),
                    ...(request.reason === undefined
                        ? {}
                        : {[MEMORY_INVALIDATED_REASON_PROPERTY]: request.reason}),
                },
                {validTo},
            );
            return Object.freeze({
                entity: entity.name,
                id: request.id,
                forgotten: true as const,
                mode,
                validTo,
            });
        });
    }

    private async writeForgetTombstones(
        entity: MemoryEntityDefinition,
        node: MemoryStoreNode,
        transaction: MemoryStoreTransaction,
    ): Promise<void> {
        const contentDigest = this.tombstoneDigest([
            'content',
            entity.name,
            memoryPayloadContentDigest(entity, toPayload(entity, node)),
        ]);
        const sourceDigest = this.tombstoneDigest(['source', entity.name, node.id]);
        await this.writeTombstone({
            keyDigest: contentDigest,
            entityKind: entity.name,
            contentDigest,
            sourceDigest,
            createdAt: new Date().toISOString(),
            reassertionPolicy: 'explicit_only',
        }, transaction);
        const rawSlotDigest = node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
        if (typeof rawSlotDigest !== 'string' || rawSlotDigest.length === 0) return;
        const slotDigest = this.tombstoneDigest(['slot', rawSlotDigest]);
        await this.writeTombstone({
            keyDigest: slotDigest,
            entityKind: entity.name,
            slotDigest,
            contentDigest,
            sourceDigest,
            createdAt: new Date().toISOString(),
            reassertionPolicy: 'explicit_only',
        }, transaction);
    }

    private async writeTombstone(
        value: z.infer<typeof MemoryTombstoneSchema>,
        transaction: MemoryStoreTransaction,
    ): Promise<void> {
        const parsed = MemoryTombstoneSchema.parse(value);
        const id = memoryTombstoneId(parsed.keyDigest);
        const collection = transaction.nodes[MEMORY_TOMBSTONE_KIND];
        const existing = await collection.getById(id, {temporalMode: 'includeEnded'});
        if (existing === null || existing === undefined) {
            await collection.create(parsed, {id});
            return;
        }
        await collection.update(id, parsed, {clearValidTo: true});
    }

    private async isContentTombstoned(
        entity: MemoryEntityDefinition,
        payload: Readonly<Record<string, unknown>>,
        transaction: MemoryStoreTransaction,
    ): Promise<boolean> {
        return await this.findContentTombstone(entity, payload, transaction) !== null;
    }

    private async findContentTombstone(
        entity: MemoryEntityDefinition,
        payload: Readonly<Record<string, unknown>>,
        transaction: MemoryStoreTransaction,
        includeEnded = false,
    ): Promise<MemoryStoreNode | null> {
        const digest = this.tombstoneDigest([
            'content',
            entity.name,
            memoryPayloadContentDigest(entity, payload),
        ]);
        const found = await transaction.nodes[MEMORY_TOMBSTONE_KIND].getById(
            memoryTombstoneId(digest),
            includeEnded ? {temporalMode: 'includeEnded'} : undefined,
        );
        return found ?? null;
    }

    private async closeTombstone(
        tombstone: MemoryStoreNode,
        transaction: MemoryStoreTransaction,
    ): Promise<void> {
        const currentValidTo = tombstone.meta.validTo;
        if (
            currentValidTo !== undefined
            && Number.isFinite(Date.parse(currentValidTo))
            && Date.parse(currentValidTo) <= Date.now()
        ) return;
        await transaction.nodes[MEMORY_TOMBSTONE_KIND].update(
            tombstone.id,
            {},
            {validTo: clampValidTo(new Date().toISOString(), tombstone.meta.validFrom)},
        );
    }

    private tombstoneDigest(parts: readonly string[]): string {
        const hmac = createHmac('sha256', this.config.integrationEncryptionKey.reveal());
        for (const part of parts) {
            const bytes = Buffer.from(part, 'utf8');
            const length = Buffer.allocUnsafe(4);
            length.writeUInt32BE(bytes.length);
            hmac.update(length);
            hmac.update(bytes);
        }
        return `sha256:${hmac.digest('hex')}`;
    }

    private async applyCandidateNodes(
        candidates: readonly MemoryCandidate[],
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
        operationDigest: string | null,
        prepared: ReadonlyMap<string, PreparedEmbedding>,
        intent: MemoryEntryIntent,
        naturalKeySourceKind: MemorySourceKind | null,
        sourceKind: MemorySourceKind | null,
        preconditions: ReadonlyMap<string, MemoryRememberPrecondition>,
    ): Promise<ReadonlyMap<string, AppliedMemoryCandidate>> {
        const applied = new Map<string, AppliedMemoryCandidate>();
        const stated = intentProps(intent);
        for (const candidate of orderCandidatesBySubject(candidates)) {
            const entity = requireEntity(definitions.entities, candidate.entity);
            const payload = this.parsePayload(entity, candidate.data);
            assertNotReservedCanonicalIdentityPayload(entity.name, payload);
            const embedding = this.embeddingProps(entity, payload, prepared.get(candidate.ref));
            const props = {
                ...toNodeProps(entity, payload),
                ...embedding,
                ...stated,
                ...entrySystemProps(context, sourceKind ?? undefined),
            };
            const collection = transaction.nodes[entity.name];
            let node: MemoryStoreNode;
            let action: MemorySaveResult['action'];
            let suppressRelations = false;
            let retiredReplay = false;

            if (entity.identityConstraint !== null) {
                try {
                    const converged = await collection.getOrCreateByConstraint(
                        entity.identityConstraint.name,
                        props,
                        {ifExists: 'return'},
                    );
                    if (converged.action === 'created') assertRememberPrecondition(preconditions.get(candidate.ref), null);
                    const guarded = converged.action === 'created'
                        ? converged
                        : await this.updateNaturalKeyCollision({
                            entity,
                            node: converged.node,
                            props,
                            sourceKind: naturalKeySourceKind,
                            context,
                            policy,
                            collection,
                            precondition: preconditions.get(candidate.ref),
                        });
                    // The landmine: a natural-key write after an invalidation
                    // lands on the EXPIRED row with its `validTo` intact, so
                    // without this the "new" entry is born invisible.
                    suppressRelations = 'suppressRelations' in guarded
                        && guarded.suppressRelations === true;
                    const revived = suppressRelations
                        ? guarded
                        : await reviveIfExpired(
                            collection,
                            guarded.node,
                            guarded.action,
                        );
                    node = revived.node;
                    action = revived.action;
                } catch (error) {
                    throw asMemoryRequestError(error, entity);
                }
            } else {
                const contentAddressed = operationDigest === null
                    && isExplicitMemorySourceKind(sourceKind ?? memorySourceKind(context));
                const contentTombstone = contentAddressed
                    ? await this.findContentTombstone(entity, payload, transaction, true)
                    : null;
                const tombstoneGeneration = contentTombstone === null
                    ? null
                    : stableSha256({
                        createdAt: contentTombstone.createdAt,
                        sourceDigest: contentTombstone.sourceDigest,
                    });
                const deterministicId = operationDigest !== null
                    ? deterministicMemoryId('node', operationDigest, candidate.ref)
                    : contentAddressed
                        ? deterministicMemoryId(
                            'node',
                            `content:${explicitCandidateContentDigest(
                                entity,
                                payload,
                                candidate,
                                context,
                                applied,
                            )}`,
                            entity.name,
                            `team:${stableSha256(context.teamId ?? '')}`,
                            ...(tombstoneGeneration === null
                                ? []
                                : [`reassertion:${tombstoneGeneration}`]),
                        )
                        : null;
                const existing = deterministicId === null
                    ? null
                    : await collection.getById(
                        deterministicId,
                        contentAddressed ? {temporalMode: 'includeEnded'} : undefined,
                    );
                if (
                    deterministicId !== null
                    && existing !== null
                    && existing !== undefined
                ) {
                    if (contentAddressed) {
                        node = existing;
                        action = 'found';
                        if (!isCurrentKnowledge(existing)) {
                            suppressRelations = true;
                            retiredReplay = true;
                        } else {
                            requireCurrentWritableNode(
                                existing,
                                {entity: entity.name, id: deterministicId},
                                context,
                                policy,
                            );
                        }
                    } else {
                        requireCurrentWritableNode(
                            existing,
                            {entity: entity.name, id: deterministicId},
                            context,
                            policy,
                        );
                        node = await collection.update(
                            deterministicId,
                            {...toNodeProps(entity, payload), ...embedding, ...stated},
                        );
                        action = 'updated';
                    }
                } else {
                    node = await collection.create(
                        props,
                        deterministicId === null ? undefined : {id: deterministicId},
                    );
                    action = 'created';
                }
                if (contentAddressed && contentTombstone !== null) {
                    await this.closeTombstone(contentTombstone, transaction);
                }
            }

            applied.set(candidate.ref, {
                entity,
                node,
                result: {...toMemoryNode(entity, node), action},
                createdForCandidate: action === 'created',
                ...(suppressRelations ? {suppressRelations: true} : {}),
                ...(retiredReplay ? {retiredReplay: true} : {}),
            });
        }
        return applied;
    }

    private async updateNaturalKeyCollision(input: Readonly<{
        entity: MemoryEntityDefinition;
        node: MemoryStoreNode;
        props: Readonly<Record<string, unknown>>;
        sourceKind: MemorySourceKind | null;
        context: McpToolContext;
        policy: MemoryAccessPolicy;
        collection: MemoryNodeCollection;
        precondition?: MemoryRememberPrecondition;
    }>): Promise<Readonly<{
        node: MemoryStoreNode;
        action: MemorySaveResult['action'];
        suppressRelations?: boolean;
    }>> {
        const existing = input.node;
        if (!isCurrentKnowledge(existing)) {
            throw new MemoryRequestError(
                `Memory entry "${existing.id}" of entity "${input.entity.name}" does not exist.`,
            );
        }
        assertNotCanonicalIdentityMutation(input.entity.name, existing);
        if (input.sourceKind !== null && isExplicitlyForgotten(existing)) {
            throw new MemoryAccessDeniedError(
                'An automatic memory writer cannot resurrect an explicitly forgotten entry.',
            );
        }
        assertMemoryWritable(input.context, input.policy);
        if (
            input.sourceKind !== null
            && existing[MEMORY_SOURCE_KIND_PROPERTY] !== input.sourceKind
        ) {
            throw new MemoryAccessDeniedError(
                'A projected memory entry cannot overwrite memory owned by another source.',
            );
        }
        assertRememberPrecondition(input.precondition, existing);
        if (
            input.sourceKind !== null
            && isStaleAutomaticObservation(existing, input.props)
        ) {
            return {node: existing, action: 'found', suppressRelations: true};
        }
        return {
            node: await input.collection.update(existing.id, input.props),
            action: 'updated',
        };
    }

    private async applyCandidateRelations(
        candidates: readonly MemoryCandidate[],
        applied: ReadonlyMap<string, AppliedMemoryCandidate>,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
        operationDigest: string | null,
        writeAuthority: MemoryClaimWriteAuthority = 'ordinary',
    ): Promise<readonly MemoryEdge[]> {
        const edges: MemoryEdge[] = [];
        const appliedRelations = new Set<string>();
        for (const candidate of candidates) {
            const current = applied.get(candidate.ref);
            if (current === undefined) {
                throw new Error(`Memory candidate "${candidate.ref}" was not applied.`);
            }
            if (current.suppressRelations === true) continue;
            for (const [relationIndex, requested] of candidate.relations.entries()) {
                const relation = definitions.relations.get(requested.relation);
                if (relation === undefined) {
                    throw new MemoryRequestError(
                        `Unknown memory relation "${requested.relation}".`,
                'candidate_relation',
                    );
                }
                let candidateTargetRef: string | null = null;
                let target: AppliedMemoryCandidate | undefined;
                if ('candidateRef' in requested.target) {
                    candidateTargetRef = requested.target.candidateRef;
                    target = applied.get(candidateTargetRef);
                } else {
                    try {
                        target = await this.loadAppliedTarget(
                            requested.target,
                            context,
                            policy,
                            definitions.entities,
                            transaction,
                        );
                    } catch (error) {
                        if (error instanceof MemoryAccessDeniedError) {
                            throw new MemoryRequestError(
                                'Memory relation target does not exist or is unavailable.',
                'candidate_relation',
                            );
                        }
                        throw error;
                    }
                }
                if (target === undefined) {
                    throw new MemoryRequestError(
                        `Memory candidate "${String(candidateTargetRef)}" does not exist.`,
                'candidate_relation',
                    );
                }
                if (target.suppressRelations === true) continue;
                const from = requested.direction === 'out' ? current : target;
                const to = requested.direction === 'out' ? target : current;
                assertMemoryWritable(context, policy);
                const reviewFence = writeAuthority === 'formation'
                    ? isAutomaticFormationReviewProtected
                    : isAutomaticFormationReviewPending;
                const touchesProtectedReview = (
                    !from.createdForCandidate
                    && reviewFence(from.entity, from.node)
                ) || (
                    !to.createdForCandidate
                    && reviewFence(to.entity, to.node)
                );
                const trustedReviewEvidence = relation.name === 'evidencedBy'
                    && (
                        writeAuthority === 'formation'
                        || writeAuthority === 'review_confirmation'
                    );
                if (touchesProtectedReview && !trustedReviewEvidence) continue;

                const payload = this.parseRelationPayload(relation, relation.name === 'evidencedBy'
                    && relation.payloadSchema.shape.contentDigest !== undefined
                    ? {...requested.data, contentDigest: memoryEvidenceContentDigest(from.entity.name, toPayload(from.entity, from.node))}
                    : requested.data ?? {});
                assertMemoryContentSafe(payload);
                const assertionDigest = stableSha256({
                    source: {entity: from.entity.name, id: from.node.id},
                    relation: relation.name,
                    target: {entity: to.entity.name, id: to.node.id},
                    payload,
                });
                if (appliedRelations.has(assertionDigest)) continue;
                appliedRelations.add(assertionDigest);
                const props = payload;
                if (relation.name === 'evidencedBy') {
                    const existingEvidence = await transaction.edges[relation.name]
                        .findByEndpoints(
                            {id: from.node.id, kind: from.entity.name},
                            {id: to.node.id, kind: to.entity.name},
                        );
                    if (
                        existingEvidence !== null
                        && existingEvidence !== undefined
                        && isLiveMemoryRelationAssertion(existingEvidence, Date.now())
                    ) {
                        if (existingEvidence.contentDigest !== payload.contentDigest) {
                            const updated = await transaction.edges[relation.name].update(existingEvidence.id, props);
                            edges.push(toMemoryEdge(relation, updated));
                        }
                        continue;
                    }
                }
                const relationOperationDigest = operationDigest ?? (
                    isExplicitMemorySourceKind(memorySourceKind(context))
                        ? assertionDigest
                        : null
                );
                const deterministicId = relationOperationDigest === null
                    ? null
                    : operationDigest === null
                        ? deterministicMemoryId(
                            'edge',
                            relationOperationDigest,
                            relation.name,
                            `team:${stableSha256(context.teamId ?? '')}`,
                        )
                        : deterministicMemoryId(
                            'edge',
                            relationOperationDigest,
                            candidate.ref,
                            String(relationIndex),
                        );
                const collection = transaction.edges[relation.name];
                let edge: MemoryStoreEdge;
                try {
                    const existing = deterministicId === null
                        ? null
                        : await collection.getById(deterministicId);
                    if (deterministicId !== null && existing !== null && existing !== undefined) {
                        if (
                            existing.fromKind !== from.entity.name
                            || existing.fromId !== from.node.id
                            || existing.toKind !== to.entity.name
                            || existing.toId !== to.node.id
                        ) {
                            throw new MemoryRequestError(
                                `Retried memory relation "${relation.name}" changed its endpoints.`,
                'candidate_relation',
                            );
                        }
                        edge = await collection.update(deterministicId, props);
                    } else {
                        edge = await collection.create(
                            {id: from.node.id, kind: from.entity.name},
                            {id: to.node.id, kind: to.entity.name},
                            props,
                            deterministicId === null ? undefined : {id: deterministicId},
                        );
                    }
                } catch (error) {
                    throw asMemoryRelationRequestError(error, relation);
                }
                edges.push(toMemoryEdge(relation, edge));
            }
        }
        return edges;
    }

    private async assertImmutableMessageAuthorBinding(input: Readonly<{
        message: MemoryStoreNode;
        created: boolean;
        relations: readonly MemoryCandidateRelation[];
        applied: ReadonlyMap<string, AppliedMemoryCandidate>;
        transaction: MemoryStoreTransaction;
    }>): Promise<void> {
        const existing = (await input.transaction.edges.authoredBy.findFrom({
            kind: 'MessageSource',
            id: input.message.id,
        })).filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()));
        if (existing.length > 1) {
            throw new MemoryAccessDeniedError(
                'A source message has more than one active author binding.',
            );
        }
        const requested = input.relations.filter(({relation}) => relation === 'authoredBy');
        if (requested.length > 1) {
            throw new MemoryAccessDeniedError(
                'A source message cannot declare more than one author binding.',
            );
        }
        const relation = requested.at(0);
        if (!input.created && existing.length !== requested.length) {
            throw new MemoryAccessDeniedError(
                'A source message author binding is immutable.',
            );
        }
        if (relation === undefined) return;
        if (relation.direction !== 'out' || !('candidateRef' in relation.target)) {
            throw new MemoryAccessDeniedError(
                'A source message author binding must target one engine-resolved identity.',
            );
        }
        const target = input.applied.get(relation.target.candidateRef);
        if (target === undefined) {
            throw new MemoryAccessDeniedError(
                'A source message author binding target could not be resolved.',
            );
        }
        const current = existing.at(0);
        if (
            current !== undefined
            && (
                current.toKind !== target.entity.name
                || current.toId !== target.node.id
            )
        ) {
            throw new MemoryAccessDeniedError(
                'A source message author binding is immutable.',
            );
        }
    }

    private async materializeEvidence(input: Readonly<{
        candidates: readonly MemoryCandidate[];
        applied: ReadonlyMap<string, AppliedMemoryCandidate>;
        registry: MemoryEvidenceRegistry;
        context: McpToolContext;
        definitions: MemoryGraphDefinitions;
        arbitrationDefinitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
        evidenceOnlyRefs?: ReadonlySet<string>;
        claimWriteAuthority: MemoryClaimWriteAuthority;
    }>): Promise<EvidenceMaterialization> {
        if (input.candidates.some((candidate) => /^(?:source:|subject:|system-)/u.test(candidate.ref))) {
            throw new MemoryRequestError('Candidate references cannot use reserved memory source namespaces.', 'evidence_materialization');
        }
        const applied = new Map(input.applied);
        const systemCandidates: MemoryCandidate[] = [];
        const referencedSources = new Set(input.candidates.flatMap((candidate) => candidate.evidenceRefs ?? []));
        const referencedAuthors = new Set(input.candidates.flatMap((candidate) => [
            ...(candidate.subject?.kind === 'refs' ? candidate.subject.refs.filter((ref) => typeof ref === 'string') : []),
            ...(candidate.personLink === undefined ? [] : [candidate.personLink.subjectRef]),
        ]));
        const registryEntries = input.claimWriteAuthority === 'ordinary' || input.claimWriteAuthority === 'memory_correct'
            ? input.registry.entries.filter((entry) => referencedSources.has(entry.ref)
                || (entry.kind === 'message' && entry.author !== undefined && referencedAuthors.has(entry.author.ref)))
            : input.registry.entries;
        const sourceEntries = new Map(registryEntries.map((entry) => [entry.ref, entry]));
        const subjectTargets = new Map<string, string>();
        const systemCandidateRefs = new Set<string>();
        const identityCanonicalizations = new Map<string, Readonly<{
            identity: AppliedMemoryCandidate;
            person: AppliedMemoryCandidate;
            authorRefs: Set<string>;
        }>>();

        const materialize = async (
            ref: string,
            entityName: string,
            data: Readonly<Record<string, unknown>>,
            relations: readonly MemoryCandidateRelation[] = [],
        ): Promise<void> => {
            if (systemCandidateRefs.has(ref)) return;
            if (input.candidates.some((candidate) => candidate.ref === ref)) {
                throw new MemoryRequestError('Candidate references cannot replace trusted memory source references.', 'evidence_materialization');
            }
            const entity = requireEntity(input.definitions.entities, entityName);
            if (entity.identityConstraint === null) {
                throw new MemoryRequestError(
                    `Engine-owned memory source "${entityName}" must have a natural identity.`,
                'evidence_materialization',
                );
            }
            const payload = this.parsePayload(entity, data);
            const collection = input.transaction.nodes[entity.name];
            let resolved = await collection.getOrCreateByConstraint(
                entity.identityConstraint.name,
                {
                    ...toNodeProps(entity, payload),
                    ...entrySystemProps(input.context, 'system'),
                },
                {ifExists: 'return'},
            );
            if (
                resolved.action !== 'created'
                && resolved.node[MEMORY_SOURCE_KIND_PROPERTY] !== 'system'
            ) {
                throw new MemoryAccessDeniedError(
                    `Canonical ${entityName} identity collides with a non-system memory entry.`,
                );
            }
            if (
                resolved.action !== 'created'
                && isImmutableEvidenceEntity(entityName)
                && stableSha256(immutableEvidencePayload(
                    entityName,
                    toPayload(entity, resolved.node),
                )) !== stableSha256(immutableEvidencePayload(entityName, payload))
            ) {
                throw new MemoryRequestError(
                    `A ${entityName} address was reused with different immutable metadata.`,
                'evidence_materialization',
                );
            }
            if (entityName === 'AgentRunSource' && resolved.action !== 'created'
                && payload.continuationId !== undefined) {
                const existingContinuation = resolved.node.continuationId;
                if (existingContinuation !== undefined && existingContinuation !== payload.continuationId) {
                    throw new MemoryRequestError('An agent run source cannot change continuation identity.', 'evidence_materialization');
                }
                if (existingContinuation === undefined) {
                    resolved = {...resolved, node: await collection.update(resolved.node.id, {continuationId: payload.continuationId})};
                }
            }
            if (entityName === 'ConversationSource' && resolved.action !== 'created') {
                const startedAt = earliestSourceInstant(resolved.node.startedAt, payload.startedAt);
                if (startedAt !== resolved.node.startedAt) {
                    resolved = {
                        ...resolved,
                        node: await collection.update(resolved.node.id, {startedAt}),
                    };
                }
            }
            if (
                entityName === 'MessageSource'
                && input.definitions.relations.has('authoredBy')
            ) {
                await this.assertImmutableMessageAuthorBinding({
                    message: resolved.node,
                    created: resolved.action === 'created',
                    relations,
                    applied,
                    transaction: input.transaction,
                });
            }
            applied.set(ref, {
                entity,
                node: resolved.node,
                result: {...toMemoryNode(entity, resolved.node), action: resolved.action},
                createdForCandidate: resolved.action === 'created',
            });
            const missingRelations: MemoryCandidateRelation[] = [];
            for (const requested of relations) {
                if (!('candidateRef' in requested.target)) {
                    missingRelations.push(requested);
                    continue;
                }
                const target = applied.get(requested.target.candidateRef);
                const relation = input.definitions.relations.get(requested.relation);
                if (target === undefined || relation === undefined) {
                    missingRelations.push(requested);
                    continue;
                }
                const from = requested.direction === 'out'
                    ? {id: resolved.node.id, kind: entity.name}
                    : {id: target.node.id, kind: target.entity.name};
                const to = requested.direction === 'out'
                    ? {id: target.node.id, kind: target.entity.name}
                    : {id: resolved.node.id, kind: entity.name};
                const existing = await input.transaction.edges[relation.name]
                    .findByEndpoints(from, to);
                if (existing === undefined) missingRelations.push(requested);
            }
            systemCandidates.push({
                ref,
                entity: entity.name,
                data: payload,
                relations: missingRelations,
            });
            systemCandidateRefs.add(ref);
        };

        const linkedPersonCandidates = new Map<string, Readonly<{
            candidate: MemoryCandidate;
            link: TrustedPersonLink;
        }>>();
        for (const candidate of input.candidates) {
            const link = resolveTrustedPersonLink(candidate, input.registry);
            if (link !== null) linkedPersonCandidates.set(link.canonicalUserId, {candidate, link});
        }

        const refreshAppliedPerson = (node: MemoryStoreNode): void => {
            const person = requireEntity(input.definitions.entities, 'Person');
            for (const [ref, saved] of applied) {
                if (saved.entity.name !== person.name || saved.node.id !== node.id) continue;
                applied.set(ref, {
                    ...saved,
                    node,
                    result: {...toMemoryNode(person, node), action: saved.result.action},
                });
            }
        };

        const canonicalPersonForAuthor = async (
            author: NonNullable<Extract<
                MemoryEvidenceRegistryEntry,
                {kind: 'message'}
            >['author']>,
        ): Promise<Readonly<{ref: string; basis: string}>> => {
            const canonicalUserId = author.canonicalUserId;
            if (canonicalUserId === undefined) {
                throw new Error('A canonical person requires a canonical user id.');
            }
            const person = requireEntity(input.definitions.entities, 'Person');
            const collection = input.transaction.nodes[person.name];
            const canonicalKey = canonicalPersonKey(canonicalUserId);
            const linked = linkedPersonCandidates.get(canonicalUserId);
            const canonical = await collection.find({
                where: (node) => node.key.eq(canonicalKey).and(currentKnowledgePredicate(node)),
                limit: 2,
            });
            let selected: MemoryStoreNode | undefined = canonical.at(0);
            if (selected !== undefined && canonicalPersonAuthority(selected) === null) {
                throw new MemoryAccessDeniedError(
                    'Canonical Person identity collides with an untrusted memory entry.',
                );
            }
            let basis = 'trusted_account_linkage';
            let adoptedMention = false;
            if (selected === undefined && linked !== undefined) {
                const linkedNode = applied.get(linked.candidate.ref)?.node;
                if (linkedNode !== undefined && isAdoptablePersonMention(linkedNode)) {
                    selected = linkedNode;
                    basis = linked.link.basis;
                    adoptedMention = true;
                }
            }
            if (selected === undefined) {
                const identifiers = authorIdentifierTokens(author);
                if (identifiers.size > 0) {
                    const people = await collection.find({
                        where: currentKnowledgePredicate,
                        limit: MEMORY_ENUMERATION_SCAN_CAP,
                    });
                    const storedIdentifiers = await this.personIdentifierTokensByNode(
                        person,
                        people,
                        input.transaction,
                    );
                    const exact = people.filter((node) => {
                        const tokens = storedIdentifiers.get(node.id);
                        return isAdoptablePersonMention(node)
                            && tokens !== undefined
                            && exactPersonIdentifiersMatch(identifiers, tokens);
                    });
                    if (exact.length === 1) {
                        selected = exact[0];
                        basis = 'exact_identifier';
                        adoptedMention = true;
                    }
                }
            }

            const ref = internalEvidenceRef('person', canonicalUserId);
            if (selected !== undefined) {
                const payload = toPayload(person, selected);
                const aliases = canonicalPersonAliases(
                    adoptedMention ? [] : payload.aliases,
                    author,
                );
                const email = canonicalPersonEmail(
                    adoptedMention ? undefined : payload.email,
                    author,
                );
                const adoptedPayload = this.parsePayload(person, {
                    ...payload,
                    key: canonicalKey,
                    fullName: author.displayName
                        ?? (adoptedMention ? author.externalId : payload.fullName),
                    aliases,
                    email,
                });
                if (
                    stableSha256(payload) !== stableSha256(adoptedPayload)
                    || selected[MEMORY_SOURCE_KIND_PROPERTY] !== 'system'
                ) {
                    selected = await collection.update(selected.id, {
                        ...toNodeProps(person, adoptedPayload),
                        ...entrySystemProps(input.context, 'system'),
                        [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: undefined,
                    });
                    refreshAppliedPerson(selected);
                }
            }
            await materialize(ref, 'Person', selected === undefined
                ? {
                    key: canonicalKey,
                    fullName: author.displayName ?? author.externalId,
                    aliases: canonicalPersonAliases([], author),
                    ...(canonicalPersonEmail(undefined, author) === undefined
                        ? {}
                        : {email: canonicalPersonEmail(undefined, author)}),
                    summary: 'Canonical person resolved from a trusted Sprout account link.',
                    tags: [],
                }
                : toPayload(person, selected));
            return Object.freeze({ref, basis});
        };

        const canonicalTeamSubject = async (): Promise<string> => {
            const teamId = input.context.teamId?.trim();
            if (!teamId) {
                throw new MemoryAccessDeniedError(
                    'A canonical team is required to resolve a team memory subject.',
                );
            }
            const ref = internalEvidenceRef('team-root', teamId);
            await materialize(ref, 'Team', {
                key: canonicalTeamKey(teamId),
                name: 'Team',
                summary: 'Internal root of the current team memory graph.',
                links: [],
                tags: [],
            });
            return ref;
        };

        const currentUserSubject = async (): Promise<string> => {
            const userId = input.context.userId?.trim();
            if (!userId) {
                throw new MemoryAccessDeniedError(
                    'A canonical user is required to resolve current_user as a memory subject.',
                );
            }
            const ref = internalEvidenceRef('person', userId);
            await materialize(ref, 'Person', {
                key: canonicalPersonKey(userId),
                fullName: 'Current user',
                aliases: [],
                summary: 'Canonical person resolved from the current Sprout principal.',
                tags: [],
            });
            return ref;
        };

        const messageEntries = registryEntries.filter(
            (entry): entry is Extract<MemoryEvidenceRegistryEntry, {kind: 'message'}> => (
                entry.kind === 'message'
            ),
        );
        const conversations = new Map<string, Extract<
            MemoryEvidenceRegistryEntry,
            {kind: 'message'}
        >>();
        for (const entry of messageEntries) {
            const key = `${entry.sourceType}\u0000${entry.sessionId}`;
            const existing = conversations.get(key);
            if (
                existing === undefined
                || (entry.observedAt ?? '').localeCompare(existing.observedAt ?? '') < 0
            ) conversations.set(key, entry);
        }
        const conversationRefs = new Map<string, string>();
        for (const [key, entry] of conversations) {
            const ref = internalEvidenceRef('conversation', key);
            conversationRefs.set(key, ref);
            await materialize(ref, 'ConversationSource', {
                sourceType: entry.sourceType,
                sessionId: entry.sessionId,
                sessionNumber: entry.sessionNumber,
                ...(entry.channelId === undefined ? {} : {channelId: entry.channelId}),
                ...(entry.threadId === undefined ? {} : {threadId: entry.threadId}),
                ...(entry.observedAt === undefined ? {} : {startedAt: entry.observedAt}),
            });
        }

        for (const entry of messageEntries) {
            const conversationRef = conversationRefs.get(
                `${entry.sourceType}\u0000${entry.sessionId}`,
            );
            if (conversationRef === undefined) {
                throw new Error('Formation conversation source was not materialized.');
            }
            const relations: MemoryCandidateRelation[] = [{
                relation: 'messageInConversation',
                direction: 'out',
                target: {candidateRef: conversationRef},
                data: {},
            }];
            if (entry.author !== undefined) {
                const identityRef = entry.author.ref;
                let personRef: string | null = null;
                let personLinkBasis: string | null = null;
                if (entry.author.canonicalUserId !== undefined) {
                    const canonical = await canonicalPersonForAuthor(entry.author);
                    personRef = canonical.ref;
                    personLinkBasis = canonical.basis;
                }
                await materialize(identityRef, 'PrincipalIdentity', {
                    platform: entry.author.platform,
                    externalId: entry.author.externalId,
                    displayName: entry.author.displayName ?? entry.author.externalId,
                    ...(entry.author.handle === undefined
                        ? {}
                        : {handle: entry.author.handle}),
                    tags: [],
                }, personRef === null ? [] : [{
                    relation: 'aliasOf',
                    direction: 'out',
                    target: {candidateRef: personRef},
                    data: {
                        status: 'asserted',
                        reason: personLinkBasis ?? 'trusted_account_linkage',
                    },
                }]);
                if (personRef !== null) {
                    const identity = applied.get(identityRef);
                    const person = applied.get(personRef);
                    if (identity === undefined || person === undefined) {
                        throw new Error('Canonical source identity was not materialized.');
                    }
                    const existing = identityCanonicalizations.get(identity.node.id);
                    if (existing === undefined) {
                        identityCanonicalizations.set(identity.node.id, {
                            identity,
                            person,
                            authorRefs: new Set([entry.author.ref]),
                        });
                    } else {
                        existing.authorRefs.add(entry.author.ref);
                    }
                }
                subjectTargets.set(entry.author.ref, personRef ?? identityRef);
                relations.push({
                    relation: 'authoredBy',
                    direction: 'out',
                    target: {candidateRef: identityRef},
                    data: {},
                });
            }
            await materialize(entry.ref, 'MessageSource', {
                sourceType: entry.sourceType,
                sessionId: entry.sessionId,
                messageId: entry.messageId,
                sessionNumber: entry.sessionNumber,
                messageNumber: entry.messageNumber,
                role: entry.role,
                ...(entry.observedAt === undefined ? {} : {observedAt: entry.observedAt}),
                contentDigest: entry.contentDigest,
            }, relations);
        }

        for (const entry of registryEntries) {
            if (entry.kind !== 'agent_run') continue;
            await materialize(entry.ref, 'AgentRunSource', {
                runId: entry.runId,
                agentName: entry.agentName,
                ...(entry.model === undefined ? {} : {model: entry.model}),
                ...(entry.continuationId === undefined
                    ? {}
                    : {continuationId: entry.continuationId}),
            });
        }

        const claimsFinalizedByCurrentBatch = new Set(input.candidates.flatMap((candidate) => {
            if (input.evidenceOnlyRefs?.has(candidate.ref) === true) return [];
            const entity = input.arbitrationDefinitions.entities.get(candidate.entity);
            const saved = applied.get(candidate.ref);
            return entity?.claim === null || entity === undefined || saved === undefined
                ? []
                : [`${entity.name}\u0000${saved.node.id}`];
        }));
        for (const {identity, person, authorRefs} of identityCanonicalizations.values()) {
            await this.canonicalizePrincipalIdentityClaimSubjects({
                identity,
                person,
                authorRefs,
                currentCandidates: input.candidates,
                claimsFinalizedByCurrentBatch,
                applied,
                definitions: input.definitions,
                arbitrationDefinitions: input.arbitrationDefinitions,
                transaction: input.transaction,
                context: input.context,
            });
        }

        const externalRefs = new Map<string, string>();
        const externalRef = async (source: MemoryExternalEvidence): Promise<string> => {
            const key = `${source.kind}\u0000${source.locator}`;
            const existing = externalRefs.get(key);
            if (existing !== undefined) return existing;
            const ref = internalEvidenceRef('external', key);
            externalRefs.set(key, ref);
            await materialize(ref, 'ExternalSource', source);
            return ref;
        };

        const claims: MemoryCandidate[] = [];
        for (const candidate of input.candidates) {
            const evidenceOnly = input.evidenceOnlyRefs?.has(candidate.ref) === true;
            const relations: MemoryCandidateRelation[] = evidenceOnly
                ? []
                : [...candidate.relations];
            const source = applied.get(candidate.ref);
            if (source === undefined) {
                throw new Error(`Memory candidate "${candidate.ref}" was not applied.`);
            }
            if (source.retiredReplay === true) {
                claims.push({...candidate, relations: []});
                continue;
            }
            const appendEvidence = async (targetRef: string): Promise<void> => {
                const target = applied.get(targetRef);
                const relation = input.definitions.relations.get('evidencedBy');
                if (target === undefined || relation === undefined) {
                    throw new MemoryRequestError(
                        `Formation evidence ref "${targetRef}" cannot be materialized.`,
                'evidence_materialization',
                    );
                }
                const existing = await input.transaction.edges[relation.name].findByEndpoints(
                    {id: source.node.id, kind: source.entity.name},
                    {id: target.node.id, kind: target.entity.name},
                );
                if (
                    existing !== null
                    && existing !== undefined
                    && isLiveMemoryRelationAssertion(existing, Date.now())
                    && existing.contentDigest === memoryEvidenceContentDigest(source.entity.name, toPayload(source.entity, source.node))
                ) return;
                relations.push({
                    relation: relation.name,
                    direction: 'out',
                    target: {candidateRef: targetRef},
                    data: {},
                });
            };
            for (const evidenceRef of candidate.evidenceRefs ?? []) {
                if (!sourceEntries.has(evidenceRef) || !applied.has(evidenceRef)) {
                    throw new MemoryRequestError(
                        `Formation evidence ref "${evidenceRef}" is not registered.`,
                'evidence_materialization',
                    );
                }
                await appendEvidence(evidenceRef);
            }
            const entity = requireEntity(input.definitions.entities, candidate.entity);
            const resolvedSubjects: MemoryCandidateTarget[] = [];
            if (entity.claim !== null && (!evidenceOnly || input.claimWriteAuthority === 'formation')) {
                const subject = candidate.subject;
                if (subject === undefined || candidate.attribute === undefined) {
                    throw new MemoryRequestError(
                        `Memory claim "${candidate.ref}" requires attribute and subject.`,
                'evidence_materialization',
                    );
                }
                if (subject.kind === 'team') {
                    resolvedSubjects.push({candidateRef: await canonicalTeamSubject()});
                } else {
                    for (const subjectRef of subject.refs) {
                        if (subjectRef === 'current_user') {
                            resolvedSubjects.push({candidateRef: await currentUserSubject()});
                            continue;
                        }
                        if (typeof subjectRef === 'string') {
                            const target = subjectTargets.get(subjectRef);
                            if (target === undefined) {
                                throw new MemoryRequestError(
                                    `Formation subject ref "${subjectRef}" is not registered.`,
                'evidence_materialization',
                                );
                            }
                            resolvedSubjects.push({candidateRef: target});
                            continue;
                        }
                        resolvedSubjects.push(subjectRef);
                    }
                }
                for (const target of evidenceOnly ? [] : uniqueCandidateTargets(resolvedSubjects)) {
                    relations.push({
                        relation: 'about',
                        direction: 'out',
                        target,
                        data: {status: 'asserted', reason: 'claim_subject'},
                    });
                }
                await this.applyClaimMetadata({
                    candidate,
                    entity,
                    subjectTargets: uniqueCandidateTargets(resolvedSubjects),
                    supportingAuthorTargets: uniqueCandidateTargets(
                        (candidate.evidenceRefs ?? []).flatMap((evidenceRef) => {
                            const evidence = sourceEntries.get(evidenceRef);
                            if (
                                evidence?.kind !== 'message'
                                || evidence.role !== 'user'
                                || evidence.author === undefined
                            ) return [];
                            const target = subjectTargets.get(evidence.author.ref);
                            return target === undefined ? [] : [{candidateRef: target}];
                        }),
                    ),
                    applied,
                    definitions: input.definitions,
                    arbitrationDefinitions: input.arbitrationDefinitions,
                    transaction: input.transaction,
                    context: input.context,
                    writeAuthority: input.claimWriteAuthority,
                    evidenceOnly,
                });
                if (applied.get(candidate.ref)?.suppressed === true) continue;
            }
            for (const external of candidate.externalEvidence ?? []) {
                await appendEvidence(await externalRef(external));
            }
            claims.push({...candidate, relations});
        }

        return Object.freeze({
            candidates: Object.freeze([...claims, ...systemCandidates]),
            applied,
        });
    }

    private async canonicalizePrincipalIdentityClaimSubjects(input: Readonly<{
        identity: AppliedMemoryCandidate;
        person: AppliedMemoryCandidate;
        authorRefs: ReadonlySet<string>;
        currentCandidates: readonly MemoryCandidate[];
        claimsFinalizedByCurrentBatch: ReadonlySet<string>;
        applied: Map<string, AppliedMemoryCandidate>;
        definitions: MemoryGraphDefinitions;
        arbitrationDefinitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
        context: McpToolContext;
    }>): Promise<void> {
        const about = input.arbitrationDefinitions.relations.get('about');
        if (about === undefined) return;
        const collection = input.transaction.edges[about.name];
        const now = Date.now();
        const inbound = (await collection.findTo({
            kind: input.identity.entity.name,
            id: input.identity.node.id,
        })).filter((edge) => isLiveMemoryRelationAssertion(edge, now));
        const claimRefs = new Map(inbound.map((edge) => [
            `${edge.fromKind}\u0000${edge.fromId}`,
            {entity: edge.fromKind, id: edge.fromId},
        ]));
        const priorityClaimKeys = new Set<string>();
        for (const candidate of input.currentCandidates) {
            const entity = input.arbitrationDefinitions.entities.get(candidate.entity);
            if (
                entity === undefined
                || entity.claim === null
                || candidate.attribute === undefined
                || candidate.subject?.kind !== 'refs'
                || candidate.subject.refs.length !== 1
            ) continue;
            const subjectRef = candidate.subject.refs[0];
            const targetsIdentity = typeof subjectRef === 'string'
                && input.authorRefs.has(subjectRef);
            const targetsCurrentUser = subjectRef === 'current_user'
                && typeof input.context.userId === 'string'
                && input.person.node.key === canonicalPersonKey(input.context.userId);
            if (!targetsIdentity && !targetsCurrentUser) continue;
            const attribute = normalizeClaimAttribute(candidate.attribute);
            if (attribute.length === 0) continue;
            const priorSlotDigest = canonicalClaimSlotDigest({
                subjectDigest: canonicalClaimSubjectDigest({
                    kind: 'refs',
                    refs: [{
                        entity: input.identity.entity.name,
                        id: input.identity.node.id,
                    }],
                }),
                attribute,
            });
            const matching = await input.transaction.nodes[entity.name].find({
                where: (node) => node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]
                    .eq(priorSlotDigest)
                    .and(currentKnowledgePredicate(node)),
                limit: 2,
            });
            for (const node of matching) {
                priorityClaimKeys.add(`${entity.name}\u0000${node.id}`);
            }
        }
        const batch = [...claimRefs.entries()]
            .sort(([leftKey], [rightKey]) => (
                Number(priorityClaimKeys.has(rightKey)) - Number(priorityClaimKeys.has(leftKey))
                || leftKey.localeCompare(rightKey)
            ))
            .slice(0, MEMORY_IDENTITY_CANONICALIZATION_BATCH_SIZE)
            .map(([, ref]) => ref);
        for (const claimRef of batch) {
            const entity = input.arbitrationDefinitions.entities.get(claimRef.entity);
            if (entity === undefined || entity.claim === null) continue;
            const node = await input.transaction.nodes[entity.name].getById(claimRef.id);
            if (node === null || node === undefined || !isCurrentKnowledge(node)) continue;
            const attribute = node[MEMORY_CLAIM_ATTRIBUTE_PROPERTY];
            if (typeof attribute !== 'string' || normalizeClaimAttribute(attribute).length === 0) {
                throw new MemoryRequestError(
                    'A claim about a principal identity has no canonical attribute.',
                );
            }
            const outgoing = (await collection.findFrom({
                kind: entity.name,
                id: node.id,
            })).filter((edge) => isLiveMemoryRelationAssertion(edge, now));
            const replaced = outgoing.filter((edge) => (
                edge.toKind === input.identity.entity.name
                && edge.toId === input.identity.node.id
            ));
            if (replaced.length === 0) continue;
            const subjectRefs = uniqueNodeRefs([
                ...outgoing.flatMap((edge): MemoryNodeRef[] => (
                    edge.toKind === input.identity.entity.name
                    && edge.toId === input.identity.node.id
                        ? []
                        : [{entity: edge.toKind, id: edge.toId}]
                )),
                {entity: input.person.entity.name, id: input.person.node.id},
            ]);
            for (const edge of replaced) {
                await collection.update(edge.id, {
                    status: 'superseded',
                    reason: 'identity_canonicalized',
                });
            }
            const personEdge = await collection.findByEndpoints(
                {kind: entity.name, id: node.id},
                {kind: input.person.entity.name, id: input.person.node.id},
            );
            if (
                personEdge === null
                || personEdge === undefined
                || !isLiveMemoryRelationAssertion(personEdge, now)
            ) {
                await collection.create(
                    {kind: entity.name, id: node.id},
                    {kind: input.person.entity.name, id: input.person.node.id},
                    {status: 'asserted', reason: 'identity_canonicalized'},
                );
            }
            const subjectNodes = await Promise.all(subjectRefs.map(async (ref) => {
                if (
                    ref.entity === input.person.entity.name
                    && ref.id === input.person.node.id
                ) return {entity: input.person.entity, node: input.person.node};
                const definition = input.arbitrationDefinitions.entities.get(ref.entity);
                if (definition === undefined) {
                    throw new MemoryRequestError(
                        `Canonical claim subject entity "${ref.entity}" is unavailable.`,
                    );
                }
                const subject = await input.transaction.nodes[definition.name].getById(ref.id);
                if (subject === null || subject === undefined || !isCurrentKnowledge(subject)) {
                    throw new MemoryRequestError('Canonical claim subject is unavailable.');
                }
                return {entity: definition, node: subject};
            }));
            const subjectDigest = canonicalClaimSubjectDigest({kind: 'refs', refs: subjectRefs});
            const slotDigest = canonicalClaimSlotDigest({subjectDigest, attribute});
            const title = renderClaimTitle({
                subjectTitles: subjectNodes.map(({entity: subjectEntity, node: subject}) => (
                    claimSubjectTitle(subjectEntity, subject)
                )),
                attribute,
            });
            const updated = await input.transaction.nodes[entity.name].update(node.id, {
                [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: slotDigest,
                [MEMORY_CLAIM_TITLE_PROPERTY]: title,
            });
            const refreshApplied = (result: AppliedMemoryCandidate): void => {
                for (const [ref, saved] of input.applied) {
                    if (saved.entity.name !== entity.name || saved.node.id !== node.id) continue;
                    input.applied.set(ref, {
                        ...saved,
                        node: result.node,
                        result: {...result.result, action: saved.result.action},
                        ...(result.suppressRelations === true ? {suppressRelations: true} : {}),
                        ...(result.suppressed === true ? {suppressed: true} : {}),
                    });
                }
            };
            if (input.claimsFinalizedByCurrentBatch.has(`${entity.name}\u0000${node.id}`)) {
                refreshApplied({
                    entity,
                    node: updated,
                    result: {...toMemoryNode(entity, updated), action: 'updated'},
                    createdForCandidate: false,
                });
                continue;
            }
            const candidateRef = internalEvidenceRef(
                'identity-claim',
                `${entity.name}\u0000${node.id}\u0000${input.person.node.id}`,
            );
            const candidate: MemoryCandidate = {
                ref: candidateRef,
                entity: entity.name,
                data: toPayload(entity, updated),
                attribute,
                subject: {kind: 'refs', refs: subjectRefs},
                relations: [],
            };
            const migrated = new Map<string, AppliedMemoryCandidate>([[candidateRef, {
                entity,
                node: updated,
                result: {...toMemoryNode(entity, updated), action: 'updated'},
                createdForCandidate: false,
            }]]);
            await this.enforceClaimSlot({
                candidate,
                entity,
                slotDigest,
                applied: migrated,
                definitions: input.arbitrationDefinitions,
                visibleEntities: input.definitions.entities,
                transaction: input.transaction,
                writeAuthority: 'formation',
            });
            const result = migrated.get(candidateRef);
            if (result === undefined) throw new Error('Canonicalized claim result is unavailable.');
            refreshApplied(result);
        }
    }

    /**
     * Confidence for automatic memory is graph-derived, never accumulated from
     * repeated model output. One user author establishes the baseline; only an
     * additional canonical author raises it. Multiple platform identities that
     * alias the same Person therefore still count once.
     */
    private async refreshFormationAuthorConfidence(
        candidates: readonly MemoryCandidate[],
        applied: ReadonlyMap<string, AppliedMemoryCandidate>,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<ReadonlyMap<string, AppliedMemoryCandidate>> {
        const refreshed = new Map(applied);
        const unique = new Map<string, AppliedMemoryCandidate>();
        for (const candidate of candidates) {
            const saved = refreshed.get(candidate.ref);
            if (saved === undefined || !isFormationOwned(saved.node)) continue;
            unique.set(`${saved.entity.name}\u0000${saved.node.id}`, saved);
        }
        for (const [key, saved] of unique) {
            const authors = await this.independentFormationAuthors(
                saved,
                definitions,
                transaction,
            );
            if (authors.size === 0) continue;
            const confidence = formationConfidenceForAuthorCount(authors.size);
            const reviewState = saved.node[MEMORY_REVIEW_STATE_PROPERTY];
            const mayActivate = isMemoryReviewProposed(
                saved.entity,
                saved.node[MEMORY_SOURCE_KIND_PROPERTY],
                reviewState,
            )
                && await this.formationReviewMayActivate(
                    saved,
                    authors,
                    definitions,
                    transaction,
                );
            const confirmedReviewState = mayActivate
                ? 'active'
                : reviewState;
            const alreadyObserved = saved.node[MEMORY_TRUST_TIER_PROPERTY] === 'observed';
            const alreadyConfident = saved.node[MEMORY_CONFIDENCE_PROPERTY] === confidence;
            const alreadyReviewed = reviewState === confirmedReviewState;
            if (alreadyObserved && alreadyConfident && alreadyReviewed) continue;
            const node = await transaction.nodes[saved.entity.name].update(saved.node.id, {
                [MEMORY_TRUST_TIER_PROPERTY]: 'observed',
                [MEMORY_CONFIDENCE_PROPERTY]: confidence,
                ...(confirmedReviewState === undefined
                    ? {}
                    : {[MEMORY_REVIEW_STATE_PROPERTY]: confirmedReviewState}),
            });
            for (const [ref, entry] of refreshed) {
                if (`${entry.entity.name}\u0000${entry.node.id}` !== key) continue;
                refreshed.set(ref, {
                    ...entry,
                    node,
                    result: {...toMemoryNode(entry.entity, node), action: entry.result.action},
                });
            }
        }
        return refreshed;
    }

    private async formationReviewMayActivate(
        saved: AppliedMemoryCandidate,
        authors: ReadonlySet<string>,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
    ): Promise<boolean> {
        const canonicalAuthorCount = [...authors].filter((author) => (
            author.startsWith(CANONICAL_PERSON_AUTHORITY_PREFIX)
        )).length;
        if (!requiresAutomaticFormationConfirmation(saved.entity)) return false;
        if (saved.entity.review?.selfAuthoredSubject !== 'active') {
            return canonicalAuthorCount >= 2;
        }
        if (!definitions.relations.has('about')) {
            return false;
        }
        const about = transaction.edges.about;
        const subjects = (await about.findFrom({
            id: saved.node.id,
            kind: saved.entity.name,
        })).filter((edge) => isLiveMemoryRelationAssertion(edge, Date.now()));
        if (subjects.length === 0) return false;
        if (subjects.every(({toKind}) => toKind === 'Team')) {
            return canonicalAuthorCount >= 2;
        }
        for (const {toKind, toId} of subjects) {
            if (toKind === 'PrincipalIdentity') {
                if (!authors.has(`PrincipalIdentity\u0000${toId}`)) return false;
                continue;
            }
            if (toKind !== 'Person') return false;
            const person = await transaction.nodes.Person.getById(toId);
            const authority = person === null || person === undefined
                ? null
                : canonicalPersonAuthority(person);
            if (authority === null || !authors.has(authority)) return false;
        }
        return true;
    }

    private async independentFormationAuthors(
        saved: AppliedMemoryCandidate,
        definitions: MemoryGraphDefinitions,
        transaction: MemoryStoreTransaction,
        allowLegacyReview = false,
    ): Promise<ReadonlySet<string>> {
        const authors = new Set<string>();
        if (
            !definitions.relations.has('evidencedBy')
            || !definitions.relations.has('authoredBy')
            || !definitions.entities.has('MessageSource')
        ) return authors;
        const edges: Readonly<Partial<Record<string, MemoryEdgeCollection>>> = transaction.edges;
        const nodes: Readonly<Partial<Record<string, MemoryNodeCollection>>> = transaction.nodes;
        const evidencedBy = edges.evidencedBy;
        const authoredByCollection = edges.authoredBy;
        const messageSources = nodes.MessageSource;
        const peopleCollection = nodes.Person;
        if (
            evidencedBy === undefined
            || authoredByCollection === undefined
            || messageSources === undefined
        ) return authors;
        const evidenceEdges = await evidencedBy.findFrom({
            id: saved.node.id,
            kind: saved.entity.name,
        });
        const messageRefs = [...new Map(evidenceEdges
            .filter((evidence) => (
                evidence.toKind === 'MessageSource'
                && isLiveMemoryRelationAssertion(evidence, Date.now())
                && (memoryEvidenceStatus(toMemoryNode(saved.entity, saved.node), evidence) === 'current'
                    || allowLegacyReview && memoryEvidenceStatus(toMemoryNode(saved.entity, saved.node), evidence) === 'unbound')
            ))
            .map((evidence) => [
                evidence.toId,
                {id: evidence.toId, kind: 'MessageSource'},
            ])).values()];
        const messages = await messageSources.getByIds(messageRefs.map(({id}) => id));
        const messagesById = new Map(messages
            .filter((message): message is MemoryStoreNode => message !== null && message !== undefined)
            .map((message) => [message.id, message]));
        const userMessageRefs = messageRefs.filter(
            ({id}) => messagesById.get(id)?.role === 'user',
        );
        const authorshipGroups = await authoredByCollection.bulkFindFrom(userMessageRefs);
        const identities = new Map<string, Readonly<{id: string; kind: string}>>();
        const personIds = new Set<string>();
        for (const authoredBy of authorshipGroups) {
            for (const authorship of authoredBy) {
                if (!isLiveMemoryRelationAssertion(authorship, Date.now())) continue;
                if (authorship.toKind === 'Person') {
                    personIds.add(authorship.toId);
                    continue;
                }
                if (authorship.toKind !== 'PrincipalIdentity') continue;
                identities.set(authorship.toId, {
                    id: authorship.toId,
                    kind: 'PrincipalIdentity',
                });
            }
        }
        const identityRefs = [...identities.values()];
        const addCanonicalPersonAuthors = async (): Promise<void> => {
            if (peopleCollection === undefined || personIds.size === 0) return;
            const people = await peopleCollection.getByIds([...personIds]);
            for (const person of people) {
                if (person === null || person === undefined || !isCurrentKnowledge(person)) continue;
                const authority = canonicalPersonAuthority(person);
                if (authority !== null) authors.add(authority);
            }
        };
        if (!definitions.relations.has('aliasOf')) {
            for (const identity of identityRefs) {
                authors.add(`PrincipalIdentity\u0000${identity.id}`);
            }
            await addCanonicalPersonAuthors();
            return authors;
        }
        const aliasOf = edges.aliasOf;
        if (aliasOf === undefined) {
            await addCanonicalPersonAuthors();
            return authors;
        }
        const aliasGroups = await aliasOf.bulkFindFrom(identityRefs);
        for (const [index, identity] of identityRefs.entries()) {
            const people = (aliasGroups[index] ?? []).filter((alias) => (
                alias.toKind === 'Person'
                && isLiveMemoryRelationAssertion(alias, Date.now())
            ));
            if (people.length === 0) {
                authors.add(`PrincipalIdentity\u0000${identity.id}`);
                continue;
            }
            for (const person of people) personIds.add(person.toId);
        }
        await addCanonicalPersonAuthors();
        return authors;
    }

    private async applyClaimMetadata(input: Readonly<{
        candidate: MemoryCandidate;
        entity: MemoryEntityDefinition;
        subjectTargets: readonly MemoryCandidateTarget[];
        supportingAuthorTargets: readonly MemoryCandidateTarget[];
        applied: Map<string, AppliedMemoryCandidate>;
        definitions: MemoryGraphDefinitions;
        arbitrationDefinitions: MemoryGraphDefinitions;
        transaction: MemoryStoreTransaction;
        context: McpToolContext;
        writeAuthority: MemoryClaimWriteAuthority;
        evidenceOnly?: boolean;
    }>): Promise<void> {
        const attribute = input.candidate.attribute;
        const subject = input.candidate.subject;
        if (attribute === undefined || subject === undefined) {
            throw new MemoryRequestError(
                `Memory claim "${input.candidate.ref}" requires attribute and subject.`,
                'claim_metadata',
            );
        }
        const saved = input.applied.get(input.candidate.ref);
        if (saved === undefined) {
            throw new Error(`Memory claim "${input.candidate.ref}" was not applied.`);
        }
        const subjectNodes: Array<Readonly<{
            ref: MemoryNodeRef;
            title: string;
            canonicalTeamRoot: boolean;
        }>> = [];
        for (const target of input.subjectTargets) {
            if ('candidateRef' in target) {
                const resolved = input.applied.get(target.candidateRef);
                if (resolved === undefined) {
                    throw new MemoryRequestError(
                        `Memory claim subject candidate "${target.candidateRef}" does not exist.`,
                'claim_metadata',
                    );
                }
                subjectNodes.push({
                    ref: {entity: resolved.entity.name, id: resolved.node.id},
                    title: claimSubjectTitle(resolved.entity, resolved.node),
                    canonicalTeamRoot: isCanonicalTeamRootNode(
                        resolved.entity,
                        resolved.node,
                        input.context.teamId,
                    ),
                });
                continue;
            }
            const targetEntity = requireEntity(input.definitions.entities, target.entity);
            const targetNode = await input.transaction.nodes[targetEntity.name].getById(target.id);
            if (targetNode === null || targetNode === undefined || !isCurrentKnowledge(targetNode)) {
                throw new MemoryRequestError(
                    `Memory claim subject "${target.entity}/${target.id}" does not exist.`,
                'claim_metadata',
                );
            }
            subjectNodes.push({
                ref: {entity: targetEntity.name, id: targetNode.id},
                title: claimSubjectTitle(targetEntity, targetNode),
                canonicalTeamRoot: isCanonicalTeamRootNode(
                    targetEntity,
                    targetNode,
                    input.context.teamId,
                ),
            });
        }
        if (subjectNodes.length === 0) {
            throw new MemoryRequestError(
                `Memory claim "${input.candidate.ref}" must resolve at least one subject.`,
                'claim_metadata',
            );
        }
        const supportingAuthorKeys = new Set(input.supportingAuthorTargets.flatMap((target) => {
            if ('candidateRef' in target) {
                const resolved = input.applied.get(target.candidateRef);
                return resolved === undefined
                    ? []
                    : [`${resolved.entity.name}\u0000${resolved.node.id}`];
            }
            return [`${target.entity}\u0000${target.id}`];
        }));
        const isAboutSupportingAuthors = subject.kind === 'refs'
            && subjectNodes.every(({ref}) => (
                (ref.entity === 'Person' || ref.entity === 'PrincipalIdentity')
                && supportingAuthorKeys.has(`${ref.entity}\u0000${ref.id}`)
            ));
        const singletonTeamRoot = subjectNodes.length === 1
            && subjectNodes[0]?.canonicalTeamRoot;
        const subjectDigest = canonicalClaimSubjectDigest(
            subject.kind === 'team' || singletonTeamRoot
                ? {kind: 'team'}
                : {kind: 'refs', refs: subjectNodes.map(({ref}) => ref)},
        );
        const claimSlotDigest = input.writeAuthority === 'memory_correct'
            && saved.preservedClaimSlotDigest !== undefined
            ? saved.preservedClaimSlotDigest
            : canonicalClaimSlotDigest({subjectDigest, attribute});
        if (saved.priorSubjectDigest !== undefined && saved.priorSubjectDigest !== subjectDigest) {
            throw new MemoryRequestError('A formation update target must match the candidate subject.',
                'claim_metadata');
        }
        const claimTitle = renderClaimTitle({
            subjectTitles: subjectNodes.map(({title}) => title),
            attribute,
        });
        if (input.evidenceOnly === true) {
            if (saved.node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] !== claimSlotDigest) {
                throw new MemoryRequestError(
                    'A formation evidence target must match the candidate subject and claim slot.',
                'claim_metadata',
                );
            }
            return;
        }
        const currentReviewState = saved.node[MEMORY_REVIEW_STATE_PROPERTY];
        const sourceKind = saved.node[MEMORY_SOURCE_KIND_PROPERTY];
        const selfAuthoredSubjectIsActive = input.entity.review?.selfAuthoredSubject === 'active'
            && isAboutSupportingAuthors;
        const reviewState = typeof currentReviewState === 'string'
            ? currentReviewState
            : sourceKind === 'formation_auto'
                && requiresAutomaticFormationConfirmation(input.entity)
                && !selfAuthoredSubjectIsActive
                ? 'proposed'
                : 'active';
        if (
            input.candidate.scalar?.operation === 'increment'
            && saved.scalarTargetSlotDigest !== undefined
            && saved.scalarTargetSlotDigest !== claimSlotDigest
        ) {
            throw new MemoryRequestError(
                `Memory scalar "${input.candidate.ref}" targets an incompatible claim slot.`,
                'claim_metadata',
            );
        }
        const normalizedScalar = input.candidate.scalar === undefined
            ? null
            : resolveMemoryClaimScalar(
                input.candidate.scalar,
                saved.scalarBase ?? null,
            );
        if (input.candidate.scalar !== undefined && normalizedScalar === null) {
            throw new MemoryRequestError(
                `Memory increment "${input.candidate.ref}" requires a compatible scalar target.`,
                'claim_metadata',
            );
        }
        const metadata = {
            [MEMORY_CLAIM_ATTRIBUTE_PROPERTY]: attribute.trim().replace(/\s+/gu, ' '),
            [MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]: claimSlotDigest,
            [MEMORY_CLAIM_TITLE_PROPERTY]: claimTitle,
            [MEMORY_REVIEW_STATE_PROPERTY]: reviewState,
            ...(normalizedScalar === null
                ? {}
                : {
                    [MEMORY_SCALAR_VALUE_PROPERTY]: normalizedScalar.value,
                    [MEMORY_SCALAR_UNIT_PROPERTY]: normalizedScalar.unit,
                }),
        };
        const unchanged = Object.entries(metadata)
            .every(([property, value]) => saved.node[property] === value);
        const node = unchanged
            ? saved.node
            : await input.transaction.nodes[input.entity.name].update(
                saved.node.id,
                {
                    ...metadata,
                    [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: new Date().toISOString(),
                },
            );
        input.applied.set(input.candidate.ref, {
            ...saved,
            node,
            result: {...toMemoryNode(input.entity, node), action: saved.result.action},
        });
        await this.enforceClaimSlot({
            candidate: input.candidate,
            entity: input.entity,
            slotDigest: claimSlotDigest,
            applied: input.applied,
            definitions: input.arbitrationDefinitions,
            visibleEntities: input.definitions.entities,
            transaction: input.transaction,
            writeAuthority: input.writeAuthority,
        });
    }

    private async enforceClaimSlot(input: Readonly<{
        candidate: MemoryCandidate;
        entity: MemoryEntityDefinition;
        slotDigest: string;
        applied: Map<string, AppliedMemoryCandidate>;
        definitions: MemoryGraphDefinitions;
        visibleEntities: ReadonlyMap<string, MemoryEntityDefinition>;
        transaction: MemoryStoreTransaction;
        writeAuthority: MemoryClaimWriteAuthority;
    }>): Promise<void> {
        const saved = input.applied.get(input.candidate.ref);
        if (saved === undefined) throw new Error('Memory claim was not applied.');
        const sourceKind = saved.node[MEMORY_SOURCE_KIND_PROPERTY];
        const tombstoneDigest = this.tombstoneDigest(['slot', input.slotDigest]);
        const tombstone = await input.transaction.nodes[MEMORY_TOMBSTONE_KIND].getById(
            memoryTombstoneId(tombstoneDigest),
        );
        if (!isExplicitMemorySourceKind(sourceKind)) {
            if (tombstone !== null && tombstone !== undefined) {
                await input.transaction.nodes[input.entity.name].hardDelete(saved.node.id);
                input.applied.set(input.candidate.ref, {
                    ...saved,
                    suppressRelations: true,
                    suppressed: true,
                });
                return;
            }
        } else if (tombstone !== null && tombstone !== undefined) {
            await this.closeTombstone(tombstone, input.transaction);
        }

        const live: MemoryAsOfCandidate[] = [];
        for (const entity of input.definitions.entities.values()) {
            if (entity.claim === null) continue;
            const nodes = await input.transaction.nodes[entity.name].find({
                where: (accessor) => accessor[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY]
                    .eq(input.slotDigest)
                    .and(currentKnowledgePredicate(accessor)),
                limit: MEMORY_ENUMERATION_SCAN_CAP + 1,
            });
            if (nodes.length > MEMORY_ENUMERATION_SCAN_CAP) {
                throw new MemoryRequestError(
                    `Memory claim slot arbitration exceeds the safe scan limit of ${String(
                        MEMORY_ENUMERATION_SCAN_CAP,
                    )} live entries.`,
                );
            }
            for (const node of nodes) {
                if (entity.name === input.entity.name && node.id === saved.node.id) continue;
                live.push({entity, node});
            }
        }
        if (sourceKind !== 'formation_auto') {
            for (const existing of live) {
                assertNotPendingAutomaticFormationReviewMutation(
                    existing.entity,
                    existing.node,
                );
            }
        }
        const duplicate = live.find(({entity, node}) => (
            entity.name === input.entity.name
            && (
                memoryPayloadContentDigest(entity, toPayload(entity, node))
                    === memoryPayloadContentDigest(input.entity, input.candidate.data)
                || memoryNormalizedScalarsEqual(
                    storedMemoryScalar(node),
                    storedMemoryScalar(saved.node),
                )
            )
        ));
        let survivor = saved;
        let survivorWasPreExisting = !saved.createdForCandidate;
        let competitors = live;
        if (duplicate !== undefined && saved.createdForCandidate) {
            let converged = duplicate.node;
            if (
                isExplicitMemorySourceKind(sourceKind)
                && !isExplicitMemorySourceKind(duplicate.node[MEMORY_SOURCE_KIND_PROPERTY])
            ) {
                const statedIntent = Object.fromEntries([
                    MEMORY_IMPORTANCE_PROPERTY,
                    MEMORY_CONFIDENCE_PROPERTY,
                    MEMORY_TRUST_TIER_PROPERTY,
                    MEMORY_OBSERVED_AT_PROPERTY,
                    MEMORY_VOLATILITY_PROPERTY,
                ].flatMap((property) => (
                    saved.node[property] === undefined
                        ? []
                        : [[property, saved.node[property]]]
                )));
                converged = await input.transaction.nodes[duplicate.entity.name].update(
                    duplicate.node.id,
                    {
                        ...statedIntent,
                        [MEMORY_SOURCE_KIND_PROPERTY]: sourceKind,
                        [MEMORY_REVIEW_STATE_PROPERTY]: 'active',
                        [MEMORY_FORMATION_OPERATION_ID_PROPERTY]: undefined,
                        [MEMORY_CONTENT_UPDATED_AT_PROPERTY]: new Date().toISOString(),
                    },
                );
            }
            await input.transaction.nodes[input.entity.name].hardDelete(saved.node.id);
            survivor = {
                entity: duplicate.entity,
                node: converged,
                result: {...toMemoryNode(duplicate.entity, converged), action: 'found'},
                createdForCandidate: false,
            };
            survivorWasPreExisting = true;
            input.applied.set(input.candidate.ref, survivor);
            competitors = live.filter(({entity, node}) => (
                entity.name !== duplicate.entity.name || node.id !== duplicate.node.id
            ));
        }

        const survivorSourceKind = survivor.node[MEMORY_SOURCE_KIND_PROPERTY];
        const savedCandidate: MemoryAsOfCandidate = {
            entity: survivor.entity,
            node: survivor.node,
        };
        const candidates = [savedCandidate, ...competitors];
        const preExistingCandidates = [
            ...(survivorWasPreExisting ? [savedCandidate] : []),
            ...competitors,
        ];
        const preExistingExplicit = preExistingCandidates.filter(
            ({node}) => isExplicitMemorySourceKind(node[MEMORY_SOURCE_KIND_PROPERTY]),
        );
        const preExistingForeign = preExistingCandidates.filter(
            ({node}) => node[MEMORY_SOURCE_KIND_PROPERTY] !== 'formation_auto',
        );
        const protectedReviewIncumbents = input.writeAuthority === 'formation'
            ? preExistingCandidates.filter(({entity, node}) => (
                isAutomaticFormationReviewProtected(entity, node)
            ))
            : [];
        const winnerPool = protectedReviewIncumbents.length > 0
            ? protectedReviewIncumbents
            : input.writeAuthority === 'memory_correct'
            ? [savedCandidate]
            : preExistingExplicit.length > 0
                ? preExistingExplicit
                : isExplicitMemorySourceKind(survivorSourceKind)
                    ? [savedCandidate]
                    : survivorSourceKind === 'formation_auto'
                        && preExistingForeign.length > 0
                        ? preExistingForeign
                    : candidates;
        const winner = [...winnerPool].sort(compareClaimCandidates)[0];
        const protectedReviewIncumbentKeys = new Set(
            protectedReviewIncumbents.length === 1
                ? protectedReviewIncumbents.map(
                    ({entity, node}) => `${entity.name}\u0000${node.id}`,
                )
                : [],
        );
        const losers = candidates.filter(({entity, node}) => (
            (entity.name !== winner.entity.name || node.id !== winner.node.id)
            && !protectedReviewIncumbentKeys.has(`${entity.name}\u0000${node.id}`)
        ));
        const winnerInstant = claimEffectiveInstant(winner);
        for (const loser of losers) {
            const retired = await input.transaction.nodes[loser.entity.name].update(
                loser.node.id,
                {[MEMORY_SUPERSEDED_BY_PROPERTY]: winner.node.id},
                {validTo: clampValidTo(winnerInstant, loser.node.meta.validFrom)},
            );
            if (
                loser.entity.name === survivor.entity.name
                && loser.node.id === survivor.node.id
            ) {
                input.applied.set(input.candidate.ref, {
                    ...survivor,
                    node: retired,
                    result: {
                        ...redactHiddenSupersession(
                            toMemoryNode(survivor.entity, retired),
                            input.visibleEntities.has(winner.entity.name),
                        ),
                        action: survivor.result.action,
                    },
                });
            }
            if (winner.entity.name !== loser.entity.name) {
                await this.applyLifecycleRelation({
                    relationName: 'contradicts',
                    from: {entity: winner.entity.name, id: winner.node.id},
                    to: {entity: loser.entity.name, id: loser.node.id},
                    reason: 'changed',
                    definitions: input.definitions,
                    transaction: input.transaction,
                    operationDigest: null,
                });
            }
            await this.applyLifecycleRelation({
                relationName: 'supersedes',
                from: {entity: winner.entity.name, id: winner.node.id},
                to: {entity: loser.entity.name, id: loser.node.id},
                reason: 'changed',
                definitions: input.definitions,
                transaction: input.transaction,
                operationDigest: null,
            });
        }
    }

    private async loadAppliedTarget(
        ref: MemoryNodeRef,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        entities: ReadonlyMap<string, MemoryEntityDefinition>,
        store: MemoryStoreCollections,
    ): Promise<AppliedMemoryCandidate> {
        const entity = requireEntity(entities, ref.entity);
        const node = await this.requireReadableNode(
            entities,
            {entity: entity.name, id: ref.id},
            context,
            policy,
            store,
        );
        return {
            entity,
            node,
            result: {...toMemoryNode(entity, node), action: 'found'},
            createdForCandidate: false,
        };
    }

    /**
     * Embeds a batch of about-to-be-written payloads.
     *
     * Always called BEFORE `store.transaction`. better-sqlite3 is synchronous
     * and a transaction holds the database's write lock for its whole duration,
     * so awaiting a proxied HTTP round trip inside one would serialize every
     * other memory write in the process behind this request's network latency.
     * The transaction gets vectors, never a promise of them.
     */
    private async prepareEmbeddings(
        items: readonly Readonly<{
            key: string;
            entity: MemoryEntityDefinition;
            payload: Readonly<Record<string, unknown>>;
        }>[],
        options: EmbeddingRequestOptions = {},
    ): Promise<ReadonlyMap<string, PreparedEmbedding>> {
        options.signal?.throwIfAborted();
        for (const item of items) assertMemoryContentSafe(item.payload);
        const empty: ReadonlyMap<string, PreparedEmbedding> = new Map();
        if (!this.embeddings.enabled) return empty;
        const targets: {key: string; text: string}[] = [];
        for (const item of items) {
            if (this.embeddingSlot(item.entity) === null) continue;
            const text = memoryEmbeddingText(item.entity, item.payload);
            if (text === null) continue;
            targets.push({key: item.key, text});
        }
        if (targets.length === 0) return empty;
        const embedded = await this.embeddings.embedDocuments(
            targets.map((target) => target.text),
            options,
        );
        options.signal?.throwIfAborted();
        // `null` is the whole batch failing. Writing partial vectors would leave
        // some rows with a fresh digest and some with a stale one for no gain;
        // the entries are stored without a vector and the backfill picks them up.
        if (embedded === null) return empty;
        return new Map(targets.map((target, index) => [target.key, Object.freeze({
            text: target.text,
            vector: embedded[index].vector,
            digest: embedded[index].digest,
        })]));
    }

    /**
     * The props that carry a vector onto the node, or explicitly remove it.
     *
     * The text is re-derived and compared because the payload a transaction
     * finally writes can differ from the one that was embedded — `correct`
     * re-reads and re-merges inside the transaction on purpose. TypeGraph
     * treats `undefined` in an update patch as an unset; omitting these keys
     * would preserve a stale semantic vector because node updates merge.
     */
    private embeddingProps(
        entity: MemoryEntityDefinition,
        payload: Readonly<Record<string, unknown>>,
        prepared: PreparedEmbedding | undefined,
    ): Record<string, unknown> {
        const slot = this.embeddingSlot(entity);
        if (slot === null) return {};
        const cleared = {
            [slot.field]: undefined,
            [embeddingDigestProperty(slot.field)]: undefined,
        };
        if (prepared === undefined) return cleared;
        if (memoryEmbeddingText(entity, payload) !== prepared.text) return cleared;
        return {
            [slot.field]: prepared.vector,
            [embeddingDigestProperty(slot.field)]: prepared.digest,
        };
    }

    /**
     * The slot this runtime can actually fill. Dimensions are fixed per field
     * at schema time, so a slot declared at a width the configured model does
     * not produce is left alone rather than written wrong.
     */
    private embeddingSlot(
        entity: MemoryEntityDefinition,
    ): Readonly<{field: string; dimensions: number}> | null {
        return entity.embeddings.find(
            (slot) => slot.dimensions === this.embeddings.dimensions,
        ) ?? null;
    }

    private parsePayload(
        entity: MemoryEntityDefinition,
        data: Readonly<Record<string, unknown>>,
    ): Record<string, unknown> {
        const parsed = entity.payloadSchema.safeParse(data);
        if (!parsed.success) {
            throw new MemoryRequestError(
                `Payload does not match entity "${entity.name}": `
                + parsed.error.issues
                    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                    .join('; '),
                'entity_payload',
            );
        }
        return parsed.data;
    }

    private parseRelationPayload(
        relation: MemoryRelationDefinition,
        data: Readonly<Record<string, unknown>>,
    ): Record<string, unknown> {
        const parsed = relation.payloadSchema.safeParse(data);
        if (!parsed.success) {
            throw new MemoryRequestError(
                `Payload does not match relation "${relation.name}": `
                + parsed.error.issues
                    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                    .join('; '),
                'relation_payload',
            );
        }
        return toRelationProps(relation, parsed.data);
    }

    private async requireReadableNode(
        entities: ReadonlyMap<string, MemoryEntityDefinition>,
        ref: MemoryNodeRef,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        store: MemoryStoreCollections,
    ): Promise<MemoryStoreNode> {
        context.signal?.throwIfAborted();
        const entity = requireEntity(entities, ref.entity);
        const node = await store.nodes[entity.name].getById(ref.id);
        context.signal?.throwIfAborted();
        // An expired entry is already absent from `getById`; a superseded or
        // retracted one is not, and must be just as unreachable by id as it is
        // by search, or `anchor` would become the way around the predicate.
        if (node === null || node === undefined || !this.isCurrentReadableKnowledge(node)) {
            throw new MemoryRequestError(
                `Memory entry "${ref.id}" of entity "${entity.name}" does not exist.`,
                'missing_target',
            );
        }
        assertMemoryReadable(context, policy);
        return node;
    }

    private async loadNeighbor(
        entities: ReadonlyMap<string, MemoryEntityDefinition>,
        ref: Readonly<{id: string; kind: string}>,
        context: McpToolContext,
        policy: MemoryAccessPolicy,
        store: MemoryStore,
    ): Promise<MemoryNode | null> {
        const entity = entities.get(ref.kind);
        if (entity === undefined) return null;
        const node = await store.nodes[entity.name].getById(ref.id);
        if (
            node === null
            || node === undefined
            || !this.isCurrentReadableKnowledge(node)
            || !isMemoryReadable(context, policy)
        ) return null;
        return toMemoryNode(entity, node);
    }
}

const LIFECYCLE_MARKER_PRIORITY: Readonly<Record<MemoryLifecycleMarker['state'], number>> =
    Object.freeze({contradicted: 1, superseded: 2, retracted: 3});

function addLifecycleMarker(
    markers: Map<string, MemoryLifecycleMarker>,
    candidate: Readonly<{
        entry: MemoryNodeRef;
        state: MemoryNode['system']['lifecycleState'];
    }>,
): void {
    if (candidate.state === 'active') return;
    const key = memoryEntryKey(candidate.entry.entity, candidate.entry.id);
    const existing = markers.get(key);
    if (
        existing !== undefined
        && LIFECYCLE_MARKER_PRIORITY[existing.state]
            >= LIFECYCLE_MARKER_PRIORITY[candidate.state]
    ) return;
    markers.set(key, Object.freeze({
        entry: Object.freeze({...candidate.entry}),
        state: candidate.state,
    }));
}

function missingMemoryEntry(ref: MemoryNodeRef): MemoryRequestError {
    return new MemoryRequestError(
        `Memory entry "${ref.id}" of entity "${ref.entity}" does not exist.`,
                'missing_target',
    );
}

function requireCurrentWritableNode(
    node: MemoryStoreNode | null | undefined,
    ref: MemoryNodeRef,
    context: McpToolContext,
    policy: MemoryAccessPolicy,
): MemoryStoreNode {
    if (node === null || node === undefined || !isCurrentKnowledge(node)) {
        throw new MemoryRequestError(
            `Memory entry "${ref.id}" of entity "${ref.entity}" does not exist.`,
                'missing_target',
        );
    }
    assertMemoryWritable(context, policy);
    return node;
}

function assertExpectedMemoryVersion(
    node: MemoryStoreNode,
    expectedVersion: number,
): void {
    if (node.meta.version === expectedVersion) return;
    throw new MemoryRequestError(
        `Memory entry version changed: expected ${expectedVersion}, found ${node.meta.version}.`,
                'version_conflict',
    );
}

function requireReviewConfirmationEvidence(
    request: MemoryConfirmRequest,
    context: McpToolContext,
): MemoryReviewConfirmationEvidence {
    if (context.origin?.kind !== 'agent') {
        throw new MemoryAccessDeniedError('Memory confirmation is available only to agent turns.');
    }
    const userId = context.userId?.trim();
    if (!userId) {
        throw new MemoryAccessDeniedError(
            'Memory confirmation requires a canonical user principal.',
        );
    }
    const matching = (context.memoryReviewConfirmations ?? []).filter((evidence) => (
        evidence.author.canonicalUserId === userId
        && evidence.reviewConfirmation.entity === request.entity
        && evidence.reviewConfirmation.id === request.id
        && evidence.reviewConfirmation.expectedVersion === request.expectedVersion
    ));
    if (matching.length !== 1) {
        throw new MemoryAccessDeniedError(
            'Memory confirmation requires one exact current-message directive from the caller.',
        );
    }
    return matching[0];
}

function assertMemoryContentSafe(value: unknown): void {
    if (isMemoryContentSafe(value)) return;
    throw new MemoryRequestError('Memory write contains sensitive content.',
                'sensitive_content');
}

function isModelVisibleMemoryEntrySafe(entry: MemoryNode): boolean {
    return isMemoryModelVisibleEntrySafe({
        entity: entry.entity,
        id: entry.id,
        updatedAt: entry.updatedAt,
        observedAt: entry.system.observedAt,
        data: entry.data,
    });
}

function isModelVisibleMemoryStoreEntrySafe(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): boolean {
    return isModelVisibleMemoryEntrySafe(toMemoryNode(entity, node));
}

function isModelFacingMemoryStoreEntry(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): boolean {
    return isActiveForModelFacingMemory(entity, node)
        && isModelVisibleMemoryStoreEntrySafe(entity, node);
}

function isModelFacingMemoryCandidate(candidate: MemoryAsOfCandidate): boolean {
    return isModelFacingMemoryStoreEntry(candidate.entity, candidate.node);
}

/**
 * The same definitions seen through the caller's `entities` selector. An unnamed selector
 * keeps everything; a named one keeps exactly what it named, and `resolveSearchEntities`
 * has already rejected any kind the caller cannot see.
 */
function narrowDefinitions(
    definitions: MemoryGraphDefinitions,
    entities: readonly string[] | undefined,
): MemoryGraphDefinitions {
    if (entities === undefined || entities.length === 0) return definitions;
    const selected = resolveSearchEntities(definitions.entities, entities);
    return Object.freeze({
        activationDigest: definitions.activationDigest,
        entities: new Map(selected.map((entity) => [entity.name, entity])),
        relations: definitions.relations,
    });
}

/** Stated importance, or the neutral middle when an entry never carried one. */
function entryImportance(node: MemoryStoreNode): number {
    const value = node[MEMORY_IMPORTANCE_PROPERTY];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0.5;
}

function selectedDefinitions(access: Readonly<{
    activationDigest: string;
    entities: ReadonlyMap<string, MemoryEntityDefinition>;
    relations: ReadonlyMap<string, MemoryRelationDefinition>;
}>): MemoryGraphDefinitions {
    return Object.freeze({
        activationDigest: access.activationDigest,
        entities: access.entities,
        relations: access.relations,
    });
}

function parseCandidateBatch(
    contract: CompiledMemoryCandidateContract,
    input: unknown,
): MemoryCandidateBatch {
    try {
        return contract.parse(input);
    } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        throw new MemoryRequestError(
            'Memory candidates do not match the active memory contract: '
            + error.issues
                .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                .join('; '),
                'candidate_contract',
        );
    }
}

function retryOperationDigest(
    context: McpToolContext,
    contract: CompiledMemoryCandidateContract,
    request: unknown,
    memoryDefinitionDigest = contract.memoryDefinitionDigest,
): string | null {
    const retryKey = context.idempotencyKey?.trim() || context.actionInstanceId?.trim();
    if (!retryKey) return null;
    return stableSha256({
        retryKey,
        memoryDefinitionDigest,
        source: memorySource(context),
        teamId: context.teamId ?? null,
        request,
    });
}

function rememberOperationDigest(
    retryIdentity: string | null,
    contract: CompiledMemoryCandidateContract,
    request: unknown,
): string | null {
    if (retryIdentity === null) return null;
    return stableSha256({
        retryIdentity,
        memoryDefinitionDigest: contract.memoryDefinitionDigest,
        request,
    });
}

function rememberRetryIdentity(
    context: McpToolContext,
): string | null {
    const retryKey = context.idempotencyKey?.trim() || context.actionInstanceId?.trim();
    if (!retryKey) return null;
    return stableSha256({
        retryKey,
        source: memorySource(context),
        origin: context.origin ?? null,
        teamId: context.teamId ?? null,
    });
}

function assertRememberJournalRequest(
    receipt: MemoryRememberJournalReceipt,
    requestDigest: string,
): void {
    if (receipt.requestDigest === requestDigest) return;
    throw new MemoryRequestError(
        'Memory remember idempotency key was already committed with a different request.',
    );
}

function deterministicMemoryId(
    kind: 'node' | 'edge',
    operationDigest: string,
    ...parts: readonly string[]
): string {
    return `memory_${kind}_${stableSha256({operationDigest, parts}).slice('sha256:'.length)}`;
}

function explicitCandidateContentDigest(
    entity: MemoryEntityDefinition,
    payload: Readonly<Record<string, unknown>>,
    candidate: MemoryCandidate,
    context: McpToolContext,
    applied: ReadonlyMap<string, AppliedMemoryCandidate>,
): string {
    const claim = entity.claim === null
        ? null
        : {
            attribute: normalizeClaimAttribute(candidate.attribute ?? ''),
            subject: explicitClaimSubjectIdentity(candidate, context, applied),
        };
    return stableSha256({
        payload: memoryPayloadContentDigest(entity, payload),
        claim,
    });
}

function explicitClaimSubjectIdentity(
    candidate: MemoryCandidate,
    context: McpToolContext,
    applied: ReadonlyMap<string, AppliedMemoryCandidate>,
): unknown {
    const subject = candidate.subject;
    if (subject === undefined) return null;
    if (subject.kind === 'team') {
        return {kind: 'team', key: canonicalTeamKey(context.teamId ?? '')};
    }
    const refs = subject.refs.map((ref) => {
        if (ref === 'current_user') {
            return {entity: 'Person', key: canonicalPersonKey(context.userId ?? '')};
        }
        if (typeof ref === 'string') return {sourceRef: ref};
        if ('candidateRef' in ref) {
            const target = applied.get(ref.candidateRef);
            if (target === undefined) throw new MemoryRequestError('Memory subject candidate is unavailable.', 'claim_metadata');
            return {entity: target.entity.name, id: target.node.id};
        }
        return {entity: ref.entity, id: ref.id};
    });
    return {
        kind: 'refs',
        refs: [...new Map(refs.map((ref) => [JSON.stringify(ref), ref])).values()]
            .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    };
}

function orderCandidatesBySubject(candidates: readonly MemoryCandidate[]): readonly MemoryCandidate[] {
    const byRef = new Map(candidates.map((candidate) => [candidate.ref, candidate]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const ordered: MemoryCandidate[] = [];
    const visit = (candidate: MemoryCandidate): void => {
        if (visited.has(candidate.ref)) return;
        if (visiting.has(candidate.ref)) throw new MemoryRequestError('Memory subjects cannot contain a candidate cycle.', 'claim_metadata');
        visiting.add(candidate.ref);
        if (candidate.subject?.kind === 'refs') {
            for (const ref of candidate.subject.refs) {
                if (typeof ref === 'string' || !('candidateRef' in ref)) continue;
                const target = byRef.get(ref.candidateRef);
                if (target === undefined) throw new MemoryRequestError('Memory subject candidate is unavailable.', 'claim_metadata');
                visit(target);
            }
        }
        visiting.delete(candidate.ref);
        visited.add(candidate.ref);
        ordered.push(candidate);
    };
    candidates.forEach(visit);
    return ordered;
}

function internalEvidenceRef(kind: string, identity: string): string {
    return `system-${kind}-${stableSha256({kind, identity}).slice('sha256:'.length, 39)}`;
}

function isImmutableEvidenceEntity(entityName: string): boolean {
    return entityName === 'ConversationSource'
        || entityName === 'MessageSource'
        || entityName === 'AgentRunSource'
        || entityName === 'ExternalSource';
}

function immutableEvidencePayload(
    entityName: string,
    payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    if (entityName === 'ExternalSource') {
        return Object.fromEntries(
            Object.entries(payload).filter(([property]) => property !== 'label'),
        );
    }
    if (entityName === 'AgentRunSource') {
        return Object.fromEntries(Object.entries(payload).filter(([property]) => property !== 'continuationId'));
    }
    if (entityName !== 'ConversationSource') return payload;
    return Object.fromEntries(
        Object.entries(payload).filter(([property]) => property !== 'startedAt'),
    );
}

function earliestSourceInstant(current: unknown, incoming: unknown): string | undefined {
    const currentValue = typeof current === 'string' ? current : undefined;
    const incomingValue = typeof incoming === 'string' ? incoming : undefined;
    if (currentValue === undefined) return incomingValue;
    if (incomingValue === undefined) return currentValue;
    return currentValue.localeCompare(incomingValue) <= 0 ? currentValue : incomingValue;
}

function assertTrustedFormationPersonLinks(
    candidates: readonly MemoryCandidate[],
    registry: MemoryEvidenceRegistry,
): void {
    const links = new Map<string, string>();
    for (const candidate of candidates) {
        if (candidate.personLink === undefined) continue;
        const trusted = resolveTrustedPersonLink(candidate, registry);
        if (trusted === null) {
            throw new MemoryRequestError(
                `Person candidate "${candidate.ref}" has an unverified principal link.`,
            );
        }
        const existing = links.get(trusted.canonicalUserId);
        if (existing !== undefined) {
            throw new MemoryRequestError(
                `Person candidates "${existing}" and "${candidate.ref}" both link to the same principal.`,
            );
        }
        links.set(trusted.canonicalUserId, candidate.ref);
    }
}

function canonicalPersonAliases(
    current: unknown,
    author: Readonly<{externalId: string; handle?: string}>,
): readonly string[] {
    const values = [
        ...(Array.isArray(current)
            ? current.filter((value): value is string => typeof value === 'string')
            : []),
        author.externalId,
        ...(author.handle === undefined ? [] : [author.handle]),
    ];
    const unique = new Map<string, string>();
    for (const value of values) {
        const normalized = value.normalize('NFC').trim();
        if (normalized.length === 0 || normalized.length > 120) continue;
        const key = normalized.toLocaleLowerCase('en-US');
        if (!unique.has(key)) unique.set(key, normalized);
    }
    return Object.freeze([...unique.values()].slice(0, 16));
}

function canonicalPersonEmail(
    current: unknown,
    author: Readonly<{platform: string; externalId: string; email?: string}>,
): string | undefined {
    if (author.email !== undefined) return author.email;
    const trusted = author.platform.toLocaleLowerCase('en-US') === 'email'
        ? author.externalId
        : undefined;
    if (trusted !== undefined) return trusted;
    return typeof current === 'string' && current.trim().length > 0 ? current : undefined;
}

function memoryTombstoneId(keyDigest: string): string {
    return `memory_tombstone_${keyDigest.slice('sha256:'.length)}`;
}

function uniqueCandidateTargets(
    targets: readonly MemoryCandidateTarget[],
): readonly MemoryCandidateTarget[] {
    const unique = new Map<string, MemoryCandidateTarget>();
    for (const target of targets) {
        const key = 'candidateRef' in target
            ? `candidate\u0000${target.candidateRef}`
            : `node\u0000${target.entity}\u0000${target.id}`;
        if (!unique.has(key)) unique.set(key, target);
    }
    return Object.freeze([...unique.values()]);
}

function claimSubjectTitle(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): string {
    if (entity.name === 'Team') return 'Team';
    if (entity.preview?.title.kind === 'field') {
        const value = toPayload(entity, node)[entity.preview.title.field];
        if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    const claimTitle = node[MEMORY_CLAIM_TITLE_PROPERTY];
    return typeof claimTitle === 'string' && claimTitle.trim().length > 0
        ? claimTitle
        : entity.name;
}

async function readFormationJournalReceipt(
    store: MemoryStoreCollections,
    operationId: string,
): Promise<MemoryFormationJournalReceipt | null> {
    const node = await store.nodes[MEMORY_FORMATION_JOURNAL_KIND].getById(
        memoryFormationJournalId(operationId),
    );
    if (node === null || node === undefined) return null;
    const parsed = MemoryFormationJournalReceiptSchema.safeParse({
        version: node.version,
        changes: node.changes,
        attributions: node.attributions,
        historyStatus: node.historyStatus ?? (node.version === 1 ? 'unavailable' : undefined),
        entryCount: node.entryCount,
        invalidatedCount: node.invalidatedCount,
        blockedCount: node.blockedCount,
    });
    if (!parsed.success) {
        throw new MemoryRequestError('The stored memory formation commit receipt is invalid.');
    }
    return Object.freeze(parsed.data);
}

async function readRememberJournalReceipt(
    store: MemoryStoreCollections,
    operationDigest: string,
): Promise<MemoryRememberJournalReceipt | null> {
    const node = await store.nodes[MEMORY_REMEMBER_JOURNAL_KIND].getById(
        memoryRememberJournalId(operationDigest),
    );
    if (node === null || node === undefined) return null;
    const parsed = MemoryRememberJournalReceiptSchema.safeParse({
        version: node.version,
        replayReceiptId: node.replayReceiptId,
        memoryDefinitionDigest: node.memoryDefinitionDigest,
        requestDigest: node.requestDigest,
        entries: node.entries,
        relations: node.relations,
        conflict: node.conflict,
    });
    if (!parsed.success) {
        throw new MemoryRequestError('The stored memory remember commit receipt is invalid.');
    }
    return Object.freeze(parsed.data);
}

function formationJournalReplayResult(
    memoryDefinitionDigest: string,
    receipt: MemoryFormationJournalReceipt,
): MemoryFormationPublishResult {
    return Object.freeze({
        memoryDefinitionDigest,
        entries: Object.freeze([]),
        relations: Object.freeze([]),
        invalidated: Object.freeze([]),
        blocked: Object.freeze([]),
        receipt,
    });
}

/**
 * The engine's own `sourceKind`.
 *
 * `sourceKind` may be forced only by `rememberForFormation`, which is the one
 * caller that is not the origin of what it writes. Everything else derives it
 * from the context, so an agent cannot state it.
 */
function entrySystemProps(
    context: McpToolContext,
    sourceKind?: MemorySourceKind,
): Record<string, unknown> {
    const authority = administratorMemoryContext(context);
    return {
        [MEMORY_SOURCE_KIND_PROPERTY]: sourceKind ?? memorySourceKind(context),
        ...(authority === undefined ? {} : {
            sproutAdministratorActorId: authority.actorUserId,
            sproutAdministratorAuditId: authority.auditId,
        }),
    };
}

/** Whether automatic formation is allowed to rewrite or retire this row. */
function isFormationOwned(node: MemoryStoreNode): boolean {
    return node[MEMORY_SOURCE_KIND_PROPERTY] === 'formation_auto';
}

function isCanonicalTeamRootNode(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
    teamId: string | undefined,
): boolean {
    const canonicalTeamId = teamId?.trim();
    return canonicalTeamId !== undefined
        && canonicalTeamId.length > 0
        && entity.name === 'Team'
        && node[MEMORY_SOURCE_KIND_PROPERTY] === 'system'
        && toPayload(entity, node).key === canonicalTeamKey(canonicalTeamId);
}

const CANONICAL_PERSON_AUTHORITY_PREFIX = 'CanonicalPerson\u0000';

function canonicalPersonAuthority(node: MemoryStoreNode): string | null {
    const key = node.key;
    if (
        node[MEMORY_SOURCE_KIND_PROPERTY] !== 'system'
        || !isCanonicalPersonKey(key)
    ) return null;
    return `${CANONICAL_PERSON_AUTHORITY_PREFIX}${key}`;
}

function isAdoptablePersonMention(node: MemoryStoreNode): boolean {
    return node[MEMORY_SOURCE_KIND_PROPERTY] !== 'system'
        && !isCanonicalPersonKey(node.key);
}

function isReservedCanonicalIdentity(
    entity: string,
    value: unknown,
): boolean {
    return entity === 'Person'
        ? isCanonicalPersonKey(value)
        : entity === 'Team' && isCanonicalTeamKey(value);
}

function assertNotCanonicalIdentityMutation(
    entity: string,
    node: MemoryStoreNode,
): void {
    if (!isReservedCanonicalIdentity(entity, node.key)) return;
    throw new MemoryAccessDeniedError(
        `Canonical ${entity} identities are managed by Sprout and cannot be modified or forgotten.`,
    );
}

function assertNotReservedCanonicalIdentityPayload(
    entity: string,
    payload: Readonly<Record<string, unknown>>,
): void {
    if (!isReservedCanonicalIdentity(entity, payload.key)) return;
    throw new MemoryAccessDeniedError(
        `Canonical ${entity} identity keys are reserved for Sprout.`,
    );
}

function assertNotPendingAutomaticFormationReviewMutation(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): void {
    if (administratorMemoryContext() !== undefined) return;
    if (isAutomaticFormationReviewPending(entity, node)) {
        throw new MemoryAccessDeniedError(
            'Reviewed automatically formed memory requires verified confirmation '
            + 'or independent supporting evidence.',
        );
    }
}

function storedMemoryScalar(node: MemoryStoreNode): MemoryNormalizedScalar | null {
    const parsed = MemoryNormalizedScalarSchema.safeParse({
        value: node[MEMORY_SCALAR_VALUE_PROPERTY],
        unit: node[MEMORY_SCALAR_UNIT_PROPERTY],
    });
    return parsed.success ? parsed.data : null;
}

function redactHiddenSupersession(node: MemoryNode, successorVisible: boolean): MemoryNode {
    if (successorVisible || node.system.supersededBy === null) return node;
    return {
        ...node,
        system: {...node.system, supersededBy: null},
    };
}

function claimEffectiveInstant(candidate: MemoryAsOfCandidate): string {
    const {entity, node} = candidate;
    const effectiveAtField = entity.claim?.effectiveAtField;
    const effectiveAtProperty = effectiveAtField === undefined
        ? undefined
        : entity.propertyAliases.get(effectiveAtField) ?? effectiveAtField;
    for (const value of [
        ...(effectiveAtProperty === undefined ? [] : [node[effectiveAtProperty]]),
        node[MEMORY_OBSERVED_AT_PROPERTY],
        node[MEMORY_CONTENT_UPDATED_AT_PROPERTY],
        node.meta.validFrom,
        node.meta.createdAt,
    ]) {
        if (typeof value !== 'string') continue;
        const instant = Date.parse(value);
        if (Number.isFinite(instant)) return new Date(instant).toISOString();
    }
    return new Date(0).toISOString();
}

function compareClaimCandidates(
    left: MemoryAsOfCandidate,
    right: MemoryAsOfCandidate,
): number {
    const leftSource = left.node[MEMORY_SOURCE_KIND_PROPERTY];
    const rightSource = right.node[MEMORY_SOURCE_KIND_PROPERTY];
    const byInstant = claimEffectiveInstant(right).localeCompare(
        claimEffectiveInstant(left),
    );
    if (byInstant !== 0) return byInstant;
    const bySource = claimSourcePriority(rightSource) - claimSourcePriority(leftSource);
    if (bySource !== 0) return bySource;
    const byEntity = left.entity.name.localeCompare(right.entity.name);
    return byEntity !== 0 ? byEntity : left.node.id.localeCompare(right.node.id);
}

function claimSourcePriority(value: unknown): number {
    switch (value) {
        case 'human_explicit': return 6;
        case 'agent_explicit': return 5;
        case 'workflow': return 4;
        case 'system': return 3;
        case 'projection': return 2;
        case 'formation_auto': return 1;
        default: return 0;
    }
}

function assertFormationSlotSourceReferences(
    candidates: readonly MemoryCandidate[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
    slotSources: Readonly<Record<string, MemoryFormationExpectedNode>>,
    targets: Readonly<Record<string, MemoryFormationMutation>>,
    evidenceTargets: Readonly<Record<string, MemoryFormationExpectedNode>>,
    invalidations: readonly MemoryFormationMutation[],
): void {
    const candidatesByRef = new Map(candidates.map((candidate) => [candidate.ref, candidate]));
    const targetedRefs = new Set([...Object.keys(targets), ...Object.keys(evidenceTargets)]);
    const mutated = new Set([...Object.values(targets), ...Object.values(evidenceTargets), ...invalidations]
        .map((target) => formationMutationKey(target.entity, target.id)));
    for (const [ref, source] of Object.entries(slotSources)) {
        const candidate = candidatesByRef.get(ref);
        if (candidate === undefined || candidate.entity !== source.entity
            || entities.get(candidate.entity)?.claim === null || candidate.attribute === undefined
            || candidate.subject === undefined || candidate.scalar?.operation === 'increment'
            || targetedRefs.has(ref)
            || mutated.has(formationMutationKey(source.entity, source.id))) {
            throw new MemoryRequestError('A formation slot source requires an additive non-increment claim of the same entity and cannot be mutated in the same publication.', 'publication_request');
        }
    }
}

function assertUniqueFormationMutationTargets(
    targets: Readonly<Record<string, MemoryFormationMutation>>,
    invalidations: readonly MemoryFormationMutation[],
    evidenceTargets: readonly MemoryFormationExpectedNode[],
): void {
    const seen = new Set<string>();
    for (const target of [...Object.values(targets), ...invalidations, ...evidenceTargets]) {
        const key = formationMutationKey(target.entity, target.id);
        if (seen.has(key)) {
            throw new MemoryRequestError(
                'A formation publication may mutate each target only once, including '
                + 'evidence-only targeting.',
                'duplicate_target',
            );
        }
        seen.add(key);
    }
}

function assertFormationEvidenceTargetReferences(
    candidates: readonly MemoryCandidate[],
    mutationTargets: Readonly<Record<string, MemoryFormationMutation>>,
    evidenceTargets: Readonly<Record<string, MemoryFormationExpectedNode>>,
): void {
    const candidatesByRef = new Map(candidates.map((candidate) => [candidate.ref, candidate]));
    const mutationRefs = new Set(Object.keys(mutationTargets));
    for (const [ref, target] of Object.entries(evidenceTargets)) {
        const candidate = candidatesByRef.get(ref);
        if (candidate === undefined) {
            throw new MemoryRequestError(
                `Formation evidence target ref "${ref}" has no candidate.`,
                'evidence_target',
            );
        }
        if (mutationRefs.has(ref)) {
            throw new MemoryRequestError(
                `Formation candidate "${ref}" cannot mutate and attach evidence only.`,
                'evidence_target',
            );
        }
        if (candidate.entity !== target.entity) {
            throw new MemoryRequestError(
                `Formation evidence target "${ref}" must have the candidate entity.`,
                'evidence_target',
            );
        }
        if (
            (candidate.evidenceRefs?.length ?? 0) === 0
            && (candidate.externalEvidence?.length ?? 0) === 0
        ) {
            throw new MemoryRequestError(
                `Formation evidence target "${ref}" requires evidence.`,
                'evidence_target',
            );
        }
    }
}

function formationMutationKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}

function assertUniqueFormationCandidateIdentities(
    candidates: readonly MemoryCandidate[],
    entities: ReadonlyMap<string, MemoryEntityDefinition>,
): void {
    const seen = new Set<string>();
    for (const candidate of candidates) {
        const entity = requireEntity(entities, candidate.entity);
        if (entity.identity.length === 0) continue;
        const key = stableSha256({
            entity: entity.name,
            identity: entity.identity.map((field) => candidate.data[field]),
        });
        if (seen.has(key)) {
            throw new MemoryRequestError(
                'A formation publication may contain each natural identity only once.',
                'duplicate_identity',
            );
        }
        seen.add(key);
    }
}

function isExplicitlyForgotten(node: MemoryStoreNode): boolean {
    return node[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY] === true;
}

function isHistoricalKnowledge(node: MemoryStoreNode): boolean {
    return node[MEMORY_RETRACTED_PROPERTY] === undefined
        || node[MEMORY_RETRACTED_PROPERTY] === null;
}

function hasFormationOperation(
    node: MemoryStoreNode,
    operationId: string | undefined,
): boolean {
    return operationId !== undefined
        && node[MEMORY_FORMATION_OPERATION_ID_PROPERTY] === operationId;
}

function matchesFormationExpectedState(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
    expected: MemoryFormationExpectedNode,
): boolean {
    return node.meta.version === expected.expectedVersion
        && memoryFormationEntryStateDigest(toMemoryNode(entity, node))
            === expected.expectedStateDigest;
}

function isDesiredFormationNode(
    input: Readonly<{
        entity: MemoryEntityDefinition;
        payload: Readonly<Record<string, unknown>>;
        context: McpToolContext;
        intent: MemoryEntryIntent;
    }>,
    node: MemoryStoreNode,
): boolean {
    if (
        !isCurrentKnowledge(node)
        || isExplicitlyForgotten(node)
        || !isFormationOwned(node)
        || stableSha256(toPayload(input.entity, node)) !== stableSha256(input.payload)
    ) return false;
    const intent = formationIntentForPayload(input.intent, input.payload);
    return sameOptionalValue(node[MEMORY_TRUST_TIER_PROPERTY], intent.trustTier)
        && sameOptionalValue(node[MEMORY_CONFIDENCE_PROPERTY], intent.confidence)
        && sameOptionalValue(node[MEMORY_IMPORTANCE_PROPERTY], intent.importance)
        && sameOptionalValue(node[MEMORY_OBSERVED_AT_PROPERTY], intent.observedAt)
        && sameOptionalValue(node[MEMORY_VOLATILITY_PROPERTY], intent.volatility);
}

function sameOptionalValue(left: unknown, right: unknown): boolean {
    return (left ?? null) === (right ?? null);
}

/**
 * Caps what an automatic write may claim about itself.
 *
 * Importance drives ranking, so an unclamped automatic entry could outrank the
 * thing a person explicitly asked to be remembered. Confidence is left alone —
 * a curator that is unsure should be able to say so — and a stated importance
 * above the ceiling is lowered rather than rejected, because refusing the whole
 * publication over a number is worse than storing the fact modestly.
 */
function clampFormationIntent(
    intent: MemoryEntryIntent,
    maxImportance: number,
): MemoryEntryIntent {
    const clamped = clampIntentImportance(intent, maxImportance);
    return {
        ...clamped,
        trustTier: 'observed',
    };
}

function formationConfidenceForAuthorCount(authorCount: number): number {
    const additionalAuthors = Math.max(0, Math.floor(authorCount) - 1);
    return Math.min(
        FORMATION_MAX_AUTHOR_CONFIDENCE,
        FORMATION_SINGLE_AUTHOR_CONFIDENCE
            + additionalAuthors * FORMATION_AUTHOR_CONFIDENCE_STEP,
    );
}

function clampIntentImportance(
    intent: MemoryEntryIntent,
    maxImportance: number,
): MemoryEntryIntent {
    const ceiling = Math.min(1, Math.max(0, maxImportance));
    return {
        ...intent,
        ...(intent.importance === undefined
            ? {}
            : {importance: Math.min(intent.importance, ceiling)}),
    };
}

function finiteUnitIntervalOrDefault(value: number, fallback: number): number {
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

function automaticMemoryRequest(request: MemoryRememberRequest): MemoryRememberRequest {
    return {
        ...request,
        intent: {...request.intent, trustTier: 'observed'},
    };
}

/**
 * Where the entry came from — decided here, never accepted from the request.
 *
 * An agent that could claim `agent_explicit` for an automatically extracted
 * entry would escape the rule that automatic formation may not overwrite what
 * a person asked to be remembered, so this is an ownership-adjacent field and
 * belongs with the dimensions rather than with the intent envelope.
 */
function memorySourceKind(context: McpToolContext): MemorySourceKind {
    if (administratorMemoryContext(context) !== undefined) return 'human_explicit';
    return context.origin?.kind === 'workflow' ? 'workflow' : 'agent_explicit';
}

/** The stated half of the system fields, validated at this boundary. */
function parseIntent(intent: MemoryEntryIntent | undefined): MemoryEntryIntent {
    if (intent === undefined) return {};
    const parsed = MemoryEntryIntentSchema.safeParse(intent);
    if (!parsed.success) {
        throw new MemoryRequestError(
            'Memory entry intent is invalid: '
            + parsed.error.issues
                .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                .join('; '),
                'intent',
        );
    }
    return parsed.data;
}

function intentProps(intent: MemoryEntryIntent): Record<string, unknown> {
    return {
        ...(intent.importance === undefined
            ? {}
            : {[MEMORY_IMPORTANCE_PROPERTY]: intent.importance}),
        ...(intent.confidence === undefined
            ? {}
            : {[MEMORY_CONFIDENCE_PROPERTY]: intent.confidence}),
        ...(intent.trustTier === undefined
            ? {}
            : {[MEMORY_TRUST_TIER_PROPERTY]: intent.trustTier}),
        ...(intent.observedAt === undefined
            ? {}
            : {[MEMORY_OBSERVED_AT_PROPERTY]: intent.observedAt}),
        ...(intent.volatility === undefined
            ? {}
            : {[MEMORY_VOLATILITY_PROPERTY]: intent.volatility}),
    };
}

/** Carries the current intent to a successor, then applies explicit overrides. */
function successorIntentProps(
    existing: MemoryStoreNode,
    overrides: MemoryEntryIntent,
): Record<string, unknown> {
    const inherited = MemoryEntryIntentSchema.safeParse({
        trustTier: existing[MEMORY_TRUST_TIER_PROPERTY],
        confidence: existing[MEMORY_CONFIDENCE_PROPERTY],
        importance: existing[MEMORY_IMPORTANCE_PROPERTY],
        observedAt: existing[MEMORY_OBSERVED_AT_PROPERTY],
        volatility: existing[MEMORY_VOLATILITY_PROPERTY],
    });
    if (!inherited.success) {
        throw new MemoryRequestError('The stored memory entry intent is invalid.');
    }
    return {...intentProps(inherited.data), ...intentProps(overrides)};
}

/** Uses a claim's own observation clock when extraction supplied one. */
function formationIntentForPayload(
    intent: MemoryEntryIntent,
    payload: Readonly<Record<string, unknown>>,
): MemoryEntryIntent {
    if (typeof payload.observedAt !== 'string') return intent;
    const parsed = MemoryEntryIntentSchema.safeParse({...intent, observedAt: payload.observedAt});
    return parsed.success ? parsed.data : intent;
}

/**
 * Places automatically extracted assertions on the graph's valid-time axis.
 * Recorded time remains the actual database write time. Event-like kinds start
 * when their event happened; other claims start when they were observed.
 */
function formationValidFrom(
    entity: string,
    payload: Readonly<Record<string, unknown>>,
    intent: MemoryEntryIntent,
): string | undefined {
    const semanticField = {
        Decision: 'decidedAt',
        Episode: 'occurredAt',
        Incident: 'detectedAt',
        OperatingRule: 'effectiveFrom',
    }[entity];
    const values = [
        ...(semanticField === undefined ? [] : [payload[semanticField]]),
        ...(entity === 'Fact' ? [payload.validAt] : []),
        payload.observedAt,
        intent.observedAt,
    ];
    for (const value of values) {
        if (typeof value !== 'string') continue;
        const milliseconds = Date.parse(value);
        if (Number.isFinite(milliseconds)) return new Date(milliseconds).toISOString();
    }
    return undefined;
}

/** Prevents out-of-order writes, including an exact redelivery that would revive retired state. */
function isStaleAutomaticObservation(
    existing: MemoryStoreNode,
    incoming: Readonly<Record<string, unknown>>,
): boolean {
    const currentValue = existing[MEMORY_OBSERVED_AT_PROPERTY];
    if (typeof currentValue !== 'string') return false;
    const current = Date.parse(currentValue);
    if (!Number.isFinite(current)) return false;

    const incomingValue = incoming[MEMORY_OBSERVED_AT_PROPERTY];
    if (typeof incomingValue !== 'string') return true;
    const observed = Date.parse(incomingValue);
    if (!Number.isFinite(observed) || observed < current) return true;
    if (observed > current) return false;

    const validTo = existing.meta.validTo;
    if (validTo === undefined) return false;
    const closed = Date.parse(validTo);
    return !Number.isFinite(closed) || closed <= Date.now();
}

/**
 * Reopens the validity window of a row a natural-key write just landed on.
 *
 * `getOrCreateByConstraint` resolves through the uniqueness entry, and that
 * entry outlives the validity window: after an invalidation it still points at
 * the expired row and hands it back with `validTo` intact. Nothing about the
 * result says so — the action reads `updated`, the props are the ones just
 * written — and the entry is invisible to every subsequent read. Clearing the
 * end preserves the original `validFrom`, so the entry keeps one continuous
 * history rather than being reborn as a stranger.
 *
 * A `validTo` still in the future is left alone: that row is live, and the
 * write it just took is the write the caller asked for.
 */
async function reviveIfExpired(
    collection: MemoryNodeCollection,
    node: MemoryStoreNode,
    action: MemorySaveResult['action'],
    options: Readonly<{clearExplicitForget?: boolean}> = {},
): Promise<Readonly<{node: MemoryStoreNode; action: MemorySaveResult['action']}>> {
    const validTo = node.meta.validTo;
    if (validTo === undefined) return {node, action};
    const closed = Date.parse(validTo);
    if (Number.isFinite(closed) && closed > Date.now()) return {node, action};
    const revived = await collection.update(
        node.id,
        {
            // Both markers described the retirement being undone. Leaving
            // `supersededBy` would keep the revived row hidden by the very
            // predicate that hides superseded entries.
            [MEMORY_INVALIDATED_REASON_PROPERTY]: undefined,
            [MEMORY_SUPERSEDED_BY_PROPERTY]: undefined,
            ...(options.clearExplicitForget === false
                ? {}
                : {[MEMORY_EXPLICITLY_FORGOTTEN_PROPERTY]: undefined}),
        },
        {clearValidTo: true},
    );
    return {node: revived, action: 'resurrected'};
}

/**
 * Writes the correction as a successor and retires the original.
 *
 * An entity that converges on an `identity` cannot do this: the uniqueness
 * entry survives the retirement, so the successor would collide with the row it
 * replaces. Refusing up front — rather than letting the store raise a
 * uniqueness error the caller cannot act on — is what makes the limitation
 * legible.
 */
async function reviseEntry(input: Readonly<{
    collection: MemoryNodeCollection;
    entity: MemoryEntityDefinition;
    existing: MemoryStoreNode;
    props: Readonly<Record<string, unknown>>;
    payload: Readonly<Record<string, unknown>>;
    reason: 'changed' | 'wrong';
    effectiveAt?: string;
}>): Promise<Readonly<{
    node: MemoryStoreNode;
    superseded: MemoryNodeRef | undefined;
    retracted: MemoryNodeRef | undefined;
}>> {
    const {collection, entity, existing} = input;
    if (entity.identityConstraint !== null && identityUnchanged(entity, existing, input.payload)) {
        throw new MemoryRequestError(
            `Memory entity "${entity.name}" converges on its identity `
            + `(${entity.identity.join(', ')}), so a corrected copy would collide with the `
            + 'entry it replaces. Correct it in place, or change an identity field.',
        );
    }
    let successor: MemoryStoreNode;
    try {
        successor = await collection.create(
            input.props,
            input.effectiveAt === undefined ? undefined : {validFrom: input.effectiveAt},
        );
    } catch (error) {
        throw asMemoryRequestError(error, entity);
    }
    const previous = {entity: entity.name, id: existing.id};
    if (input.reason === 'wrong') {
        await collection.update(existing.id, {
            [MEMORY_RETRACTED_PROPERTY]: true,
            [MEMORY_RETRACTION_REASON_PROPERTY]: 'wrong',
        });
        return {node: successor, superseded: undefined, retracted: previous};
    }
    const validTo = clampValidTo(
        input.effectiveAt ?? new Date().toISOString(),
        existing.meta.validFrom,
    );
    await collection.update(
        existing.id,
        {[MEMORY_SUPERSEDED_BY_PROPERTY]: successor.id},
        {validTo},
    );
    return {node: successor, superseded: previous, retracted: undefined};
}

function identityUnchanged(
    entity: MemoryEntityDefinition,
    existing: MemoryStoreNode,
    payload: Readonly<Record<string, unknown>>,
): boolean {
    const current = toPayload(entity, existing);
    return entity.identity.every((field) => current[field] === payload[field]);
}

/**
 * The store refuses an inverted validity window with `INVERTED_VALIDITY_WINDOW`
 * rather than clamping it, and a row created moments ago in a clock-skewed
 * process can hold a `validFrom` in the future. Retiring an entry must not fail
 * on that.
 */
function memorySource(context: McpToolContext): string {
    if (context.origin?.kind === 'workflow') {
        return `workflow:${context.origin.workflowName}`;
    }
    const source = context.origin?.kind === 'agent'
        ? context.origin.agentName
        : context.agentName;
    if (source !== undefined && source.trim().length > 0) return source;
    throw new MemoryAccessDeniedError('Memory invocation requires an exact caller origin.');
}

/**
 * A uniqueness collision here means the natural key is already taken by an entry
 * the caller cannot see, so it is a caller-fixable request error rather than an
 * internal failure.
 */
function asMemoryRequestError(error: unknown, entity: MemoryEntityDefinition): Error {
    if (!isConstraintError(error)) return error instanceof Error ? error : new Error(String(error));
    return new MemoryRequestError(
        `A different "${entity.name}" entry already holds this `
        + `${entity.identity.join(', ')} in the team graph.`,
                'entity_identity',
    );
}

function asMemoryRelationRequestError(
    error: unknown,
    relation: MemoryRelationDefinition,
): Error {
    if (!isConstraintError(error)) return error instanceof Error ? error : new Error(String(error));
    return new MemoryRequestError(
        `Relation "${relation.name}" violates its declared graph constraints.`,
                'relation_constraint',
    );
}

function formationComparisonEntities(
    source: MemoryEntityDefinition,
    permitted: ReadonlyMap<string, MemoryEntityDefinition>,
): readonly MemoryEntityDefinition[] {
    const temporal = source.name === 'Fact' || source.name === 'Episode';
    return Object.freeze(
        [...permitted.values()]
            .filter((entity) => entity.name === source.name
                || (source.claim !== null && entity.claim !== null)
                || (temporal && (entity.name === 'Fact' || entity.name === 'Episode')))
            .sort((left, right) => left.name.localeCompare(right.name)),
    );
}

function formationEvidenceAuthor(
    registry: MemoryEvidenceRegistry | undefined,
    subjectRef: string,
): NonNullable<Extract<MemoryEvidenceRegistryEntry, {kind: 'message'}>['author']> | null {
    for (const entry of registry?.entries ?? []) {
        if (entry.kind === 'message' && entry.author?.ref === subjectRef) {
            return entry.author;
        }
    }
    return null;
}

function uniqueNodeRefs(refs: readonly MemoryNodeRef[]): readonly MemoryNodeRef[] {
    return Object.freeze([...new Map(refs.map((ref) => [
        memoryEntryKey(ref.entity, ref.id),
        {entity: ref.entity, id: ref.id},
    ])).values()].sort((left, right) => left.entity.localeCompare(right.entity)
        || left.id.localeCompare(right.id)));
}

function nodeRefSignature(refs: readonly MemoryNodeRef[]): string {
    return JSON.stringify(uniqueNodeRefs(refs));
}

function formationSnapshot(
    entity: MemoryEntityDefinition,
    node: MemoryStoreNode,
): MemoryFormationSnapshot {
    return Object.freeze({entry: toMemoryNode(entity, node), revision: node.meta.version,
        claimSlotDigest: typeof node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] === 'string'
            ? node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY] : null});
}

function uniqueFormationSnapshots(
    snapshots: readonly MemoryFormationSnapshot[],
    limit: number,
): MemoryFormationSnapshot[] {
    const unique = new Map<string, MemoryFormationSnapshot>();
    for (const snapshot of snapshots) {
        const key = memoryEntryKey(snapshot.entry.entity, snapshot.entry.id);
        if (!unique.has(key)) unique.set(key, snapshot);
        if (unique.size === limit) break;
    }
    return [...unique.values()];
}

function roundRobinFormationSnapshots(
    groups: readonly (readonly MemoryFormationSnapshot[])[],
    limit: number,
): readonly MemoryFormationSnapshot[] {
    const result = new Map<string, MemoryFormationSnapshot>();
    const longest = Math.max(0, ...groups.map((group) => group.length));
    for (let index = 0; index < longest; index += 1) {
        for (const group of groups) {
            if (index >= group.length) continue;
            const snapshot = group[index];
            const key = memoryEntryKey(snapshot.entry.entity, snapshot.entry.id);
            if (!result.has(key)) result.set(key, snapshot);
            if (result.size === limit) break;
        }
        if (result.size === limit) break;
    }
    return Object.freeze([...result.values()]);
}

function memoryEntryKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}

function parseMemoryEntryKey(key: string): MemoryNodeRef {
    const separator = key.indexOf('\u0000');
    if (separator < 1) throw new Error('Invalid internal memory entry key.');
    return {entity: key.slice(0, separator), id: key.slice(separator + 1)};
}

function embeddingAttribution(
    context: McpToolContext,
    operation: 'recall' | 'write' | 'formation',
): EmbeddingUsageAttribution {
    return {
        userId: context.userId ?? null,
        teamId: context.teamId ?? null,
        agentRunId: context.parentRunId ?? null,
        workflowRunId: context.workflowRun?.id ?? null,
        stepId: context.workflowRun?.nodeId ?? null,
        conversationId: context.scopeSource === 'slack' || context.scopeSource === 'telegram'
            ? context.scopeId ?? null : null,
        operation,
    };
}

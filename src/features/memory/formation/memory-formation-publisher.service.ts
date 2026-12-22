import {Injectable, Logger, Optional} from '@nestjs/common';
import {MemoryFormationJobRepository} from './memory-formation-job.repository';
import {MemoryHistoryAttributionSchema, withMemoryHistoryContext} from '../history/memory-history.contracts';
import {AppConfig} from '../../../platform/config/app.config';
import type {McpToolContext} from '../../mcp/contracts/mcp-tool.types';
import type {MemoryCandidate} from '../memory-candidate';
import {
    compileMemoryCandidateContract,
} from '../memory-candidate-compiler';
import {
    MemoryAccessDeniedError,
    MemoryRequestError,
    type MemoryNode,
} from '../memory.contracts';
import {MemoryEntityRegistryService} from '../memory-entity-registry.service';
import {restrictMemoryGraphDefinitions} from '../memory-graph-definitions';
import {
    MemoryService,
    type MemoryFormationPublishResult,
    type MemoryFormationSnapshot,
} from '../memory.service';
import {
    MEMORY_CURATOR_AGENT_NAME,
    MEMORY_FORMATION_MAX_CANDIDATES,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_RECONCILE_MAX_EXISTING,
    type MemoryFormationJob,
} from './memory-formation.contracts';
import {
    planMemoryFormationDecisions,
    type MemoryFormationDecision,
    type MemoryFormationDecisionRecord,
    type MemoryFormationExistingEntry,
} from './memory-formation-decisions';
import {MemoryFormationPermanentError} from './memory-formation-curator.service';
import {memoryFormationCandidateIntent} from './memory-formation-observation';
import {
    MemoryFormationExecutionPlanSchema,
    memoryFormationEntryStateDigest,
    memoryFormationOperationId,
    type MemoryFormationExecutionPlan,
    type MemoryFormationPublicationReceipt,
} from './memory-formation-publication';

export type MemoryFormationPublication = Readonly<{
    receipt?: MemoryFormationPublicationReceipt;
    records: readonly MemoryFormationDecisionRecord[];
    entryCount: number;
    invalidatedCount: number;
    blockedCount: number;
}>;

/**
 * Everything `memory.formation.mode: auto` does after the model has spoken.
 *
 * It owns the deterministic recall the reconciliation phase reasons over, the
 * translation of decisions into writes, and structured evidence publication. The rule
 * that automatic formation may not rewrite human knowledge is applied here by
 * the planner and again inside `rememberForFormation`; this service is the
 * place where a violation becomes visible, because the entries the store
 * refused come back as `blocked` and are counted.
 */
@Injectable()
export class MemoryFormationPublisherService {
    private readonly logger = new Logger(MemoryFormationPublisherService.name);

    constructor(
        private readonly memory: MemoryService,
        private readonly definitions: MemoryEntityRegistryService,
        private readonly config: AppConfig,
        @Optional() private readonly jobs?: MemoryFormationJobRepository,
    ) {}

    /**
     * The entries the reconciliation phase is allowed to compare against.
     *
     * Candidate retrieval is topical and claim-subject aware rather than a
     * recent-entry window. Its vector leg is internal to reconciliation and
     * does not inherit the user-facing vector-pass switch; an unavailable
     * embedding provider or vector store leaves the FTS and exact-slot legs
     * intact. This read never records access stamps, because curator comparison
     * is not evidence that an entry helped an agent answer a user.
     */
    async recallExisting(
        job: MemoryFormationJob,
        claims: readonly MemoryCandidate[],
    ): Promise<readonly MemoryFormationSnapshot[]> {
        if (claims.length === 0) return [];
        const memoryPolicy = job.formationPolicy;
        const permitted = restrictMemoryGraphDefinitions(
            this.definitions.collect(),
            memoryPolicy.enabled ? memoryPolicy.entities ?? undefined : [],
        );
        try {
            return await this.memory.searchForFormationSnapshots(
                {
                    claims,
                    ...(job.evidenceRegistry === undefined
                        ? {}
                        : {evidenceRegistry: job.evidenceRegistry}),
                    entities: [...permitted.entities.keys()].sort(),
                    limit: MEMORY_FORMATION_RECONCILE_MAX_EXISTING,
                },
                this.contextFor(job),
            );
        } catch (error) {
            if (error instanceof MemoryRequestError) {
                throw new MemoryFormationPermanentError(
                    'formation_recall_request_invalid',
                    'The admitted memory formation comparison is incompatible with the '
                    + 'current graph contract.',
                );
            }
            if (error instanceof MemoryAccessDeniedError) {
                throw new MemoryFormationPermanentError(
                    'formation_recall_access_denied',
                    'The admitted memory formation comparison no longer has access to its '
                    + 'canonical team graph.',
                );
            }
            throw error;
        }
    }

    async publish(input: Readonly<{
        job: MemoryFormationJob;
        claims: readonly MemoryCandidate[];
        decisions: readonly MemoryFormationDecision[];
        existing: readonly MemoryFormationSnapshot[];
    }>): Promise<MemoryFormationPublication> {
        return this.publishPrepared(input.job, this.preparePublication(input));
    }

    preparePublication(input: Readonly<{
        job: MemoryFormationJob;
        claims: readonly MemoryCandidate[];
        decisions: readonly MemoryFormationDecision[];
        existing: readonly MemoryFormationSnapshot[];
    }>): MemoryFormationExecutionPlan {
        const {contract, maxImportance} = this.publicationContract(input.job);
        let claims: readonly MemoryCandidate[];
        try {
            claims = contract.parse({candidates: input.claims}).candidates;
        } catch {
            throw new MemoryFormationPermanentError(
                'memory_claim_not_permitted',
                'A formation claim no longer satisfies the source agent memory contract.',
            );
        }
        for (const decision of input.decisions) {
            if (decision.action !== 'ADD' || decision.slotSource === undefined || decision.slotSource === null) continue;
            const candidate = claims.find(({ref}) => ref === decision.ref);
            const source = input.existing.find(({entry}) => entry.entity === decision.slotSource?.entity
                && entry.id === decision.slotSource.id);
            if (candidate === undefined || source === undefined || candidate.entity !== source.entry.entity
                || candidate.attribute === undefined || candidate.subject === undefined
                || candidate.scalar?.operation === 'increment'
                || !source.candidateRefs?.includes(candidate.ref)
                || !source.entry.system.claimAttribute || !source.claimSlotDigest) {
                throw new MemoryFormationPermanentError('formation_slot_source_invalid',
                    'A slot source must be an eligible retained claim of the same entity and resolved subject.');
            }
        }
        const eligibleDecisions = input.decisions.map((decision): MemoryFormationDecision => {
            if (decision.action === 'ADD' || decision.target === undefined || decision.target === null) return decision;
            const target = input.existing.find(({entry}) => entry.entity === decision.target?.entity
                && entry.id === decision.target.id);
            const refs = decision.action === 'NOOP' ? target?.sameSlotCandidateRefs : target?.candidateRefs;
            return refs !== undefined && !refs.includes(decision.ref) ? {ref: decision.ref, action: 'ADD'} : decision;
        });
        const plan = planMemoryFormationDecisions({
            claims,
            decisions: eligibleDecisions,
            existing: input.existing.map(({entry}) => toPlannerEntry(entry)),
        });
        const existingByRef = new Map(input.existing.map((snapshot) => [
            entryKey(snapshot.entry.entity, snapshot.entry.id),
            snapshot,
        ]));
        const expectedNode = <Target extends Readonly<{entity: string; id: string}>>(
            target: Target,
        ) => {
            const snapshot = existingByRef.get(entryKey(target.entity, target.id));
            if (snapshot === undefined) {
                throw new MemoryFormationPermanentError(
                    'formation_target_snapshot_missing',
                    'A planned formation mutation has no staged target snapshot.',
                );
            }
            return {
                ...target,
                expectedVersion: snapshot.revision,
                expectedStateDigest: memoryFormationEntryStateDigest(snapshot.entry),
            };
        };
        const observedAt = input.job.createdAt.toISOString();
        const request = {
            candidates: plan.candidates,
            candidateIntents: Object.fromEntries(plan.candidates.map((candidate) => [
                candidate.ref, memoryFormationCandidateIntent(candidate, input.job),
            ])),
            targets: Object.fromEntries(Object.entries(plan.targets).map(([ref, target]) => [
                ref,
                expectedNode(target),
            ])),
            evidenceTargets: Object.fromEntries(
                Object.entries(plan.evidenceTargets).map(([ref, target]) => [
                    ref,
                    expectedNode(target),
                ]),
            ),
            ...(Object.keys(plan.slotSources).length === 0 ? {} : {
                slotSources: Object.fromEntries(Object.entries(plan.slotSources).map(([ref, source]) => [
                    ref, expectedNode(source),
                ])),
            }),
            invalidate: plan.invalidate.map(expectedNode),
            intent: {
                trustTier: 'observed' as const,
                confidence: 0.6,
                importance: effectiveAutoImportance(
                    this.config.memoryFormationMaxAutoImportance,
                    maxImportance,
                ),
                observedAt,
            },
            invalidatedAt: observedAt,
            ...(input.job.evidenceRegistry === undefined
                ? {}
                : {evidenceRegistry: input.job.evidenceRegistry}),
        };
        return MemoryFormationExecutionPlanSchema.parse({
            memoryDefinitionDigest: contract.memoryDefinitionDigest,
            operationId: memoryFormationOperationId(
                input.job.id,
                contract.memoryDefinitionDigest,
                request,
            ),
            request,
            records: plan.records,
        });
    }

    async publishPrepared(
        job: MemoryFormationJob,
        staged: MemoryFormationExecutionPlan,
        signal?: AbortSignal,
    ): Promise<MemoryFormationPublication> {
        signal?.throwIfAborted();
        const plan = MemoryFormationExecutionPlanSchema.parse(staged);
        if (plan.memoryDefinitionDigest !== job.memoryDefinitionDigest) {
            throw new MemoryFormationPermanentError(
                'memory_definition_changed',
                'The staged publication does not match the admitted memory definitions.',
            );
        }
        if (plan.operationId !== memoryFormationOperationId(
            job.id,
            plan.memoryDefinitionDigest,
            plan.request,
        )) {
            throw new MemoryFormationPermanentError(
                'publication_plan_operation_mismatch',
                'The staged memory publication operation identity is invalid.',
            );
        }
        if (plan.request.candidates.length === 0 && plan.request.invalidate.length === 0) {
            return Object.freeze({
                records: plan.records,
                entryCount: 0,
                invalidatedCount: 0,
                blockedCount: 0,
            });
        }
        let published: MemoryFormationPublishResult;
        try {
            const jobs = this.jobs;
            const sourceJobs = jobs === undefined ? [] : (await Promise.all(job.sourceTurnJobIds.map((id) => jobs.findById(id))))
                .filter((source): source is MemoryFormationJob => source !== null && source.teamId === job.teamId);
            const attributions = (sourceJobs.length > 0 ? sourceJobs : [job]).map((source) => MemoryHistoryAttributionSchema.parse({
                runId: source.sourceRunId, conversationKey: source.conversationKey, agentId: source.sourceAgentName,
                userId: source.requestingUserId, workflowRunId: source.sourceWorkflowRunId,
                workflowStepId: source.sourceWorkflowNodeId, formationJobId: job.id,
            }));
            published = await withMemoryHistoryContext({attributions, source: 'formation_auto',
                stage: job.jobKind === 'consolidation' ? 'consolidation' : 'publication'}, () => this.memory.rememberForFormation(
                plan.request,
                this.contextFor(job),
                {
                    jobId: job.id,
                    maxImportance: plan.request.intent.importance,
                    memoryDefinitionDigest: plan.memoryDefinitionDigest,
                    operationId: plan.operationId,
                },
                {signal},
            ));
        } catch (error) {
            if (error instanceof MemoryRequestError) {
                throw new MemoryFormationPermanentError(
                    'formation_publication_request_invalid',
                    `The staged memory publication failed request validation (${error.reason}).`,
                );
            }
            if (error instanceof MemoryAccessDeniedError) {
                throw new MemoryFormationPermanentError(
                    'formation_publication_access_denied',
                    'The staged memory publication is denied by memory access policy.',
                );
            }
            throw error;
        }
        if (published.receipt.blockedCount > 0) {
            this.logger.warn(
                `Memory formation refused ${published.receipt.blockedCount} write(s) that would have `
                + `landed on entries it does not own job=${job.id}.`,
            );
        }
        return Object.freeze({
            records: plan.records,
            receipt: published.receipt,
            entryCount: published.receipt.entryCount,
            invalidatedCount: published.receipt.invalidatedCount,
            blockedCount: published.receipt.blockedCount,
        });
    }

    private publicationContract(job: MemoryFormationJob) {
        const active = this.definitions.collect();
        const memoryPolicy = job.formationPolicy;
        if (!memoryPolicy.enabled) {
            throw new MemoryFormationPermanentError(
                'source_agent_formation_disabled',
                'The source run did not permit automatic memory formation.',
            );
        }
        const permitted = restrictMemoryGraphDefinitions(
            active,
            memoryPolicy.entities ?? undefined,
        );
        const contract = compileMemoryCandidateContract(permitted, {
            maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
            maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
            sourceReferences: true,
        });
        if (contract.memoryDefinitionDigest !== job.memoryDefinitionDigest) {
            throw new MemoryFormationPermanentError(
                'memory_definition_changed',
                'Memory definitions changed before formation publication.',
            );
        }
        return {permitted, contract, maxImportance: memoryPolicy.maxImportance};
    }

    /**
     * The invocation context every formation write runs under.
     *
     * `idempotencyKey` is the job id and nothing else: it is what makes the
     * second attempt of a job converge on the entries the first one wrote
     * instead of duplicating them, and `rememberForFormation` refuses a
     * publication whose key is not the job id precisely so this cannot drift.
     */
    private contextFor(job: MemoryFormationJob): McpToolContext {
        return {
            origin: {kind: 'agent', agentName: MEMORY_CURATOR_AGENT_NAME},
            agentName: MEMORY_CURATOR_AGENT_NAME,
            userId: job.requestingUserId,
            teamId: job.teamId,
            parentRunId: job.sourceRunId,
            idempotencyKey: job.id,
        };
    }
}

function effectiveAutoImportance(globalMaximum: number, sourceAgentMaximum: number): number {
    return Math.min(
        1,
        Math.max(0, globalMaximum),
        Math.max(0, sourceAgentMaximum),
    );
}

function entryKey(entity: string, id: string): string {
    return `${entity}\u0000${id}`;
}

export function toPlannerEntry(node: MemoryNode): MemoryFormationExistingEntry {
    return {
        entity: node.entity,
        id: node.id,
        sourceKind: node.system.sourceKind,
        claimAttribute: node.system.claimAttribute,
        normalizedScalar: node.system.normalizedScalar,
    };
}

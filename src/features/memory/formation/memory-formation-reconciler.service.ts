import {Inject, Injectable, Optional} from '@nestjs/common';
import {MemoryHistoryService} from '../history/memory-history.service';
import {AgentConfigSchema, type AgentConfig} from '../../agent-configs/schemas/agent-config.schema';
import {LlmExecutorService} from '../../agents/llm/llm-executor.service';
import type {LlmExecutor} from '../../agents/llm/contracts/executor.types';
import {CredentialManagerService} from '../../identity/auth/credential-manager.service';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';
import type {MemoryCandidate} from '../memory-candidate';
import type {MemoryNode} from '../memory.contracts';
import {MemoryService} from '../memory.service';
import {MEMORY_TOMBSTONE_KIND} from '../memory-tombstone';
import {
    isMemoryContentSafe,
    isMemoryModelVisibleEntrySafe,
} from '../memory-privacy';
import {
    MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
    MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_TOKENS,
    MEMORY_CURATOR_AGENT_NAME,
    type MemoryFormationJob,
} from './memory-formation.contracts';
import {MemoryFormationPermanentError} from './memory-formation-curator.service';
import {attachCuratorValidationIssues, sanitizedCuratorValidationIssues} from './memory-formation-curator-repair';
import {
    MEMORY_FORMATION_DECISION_JSON_SCHEMA,
    MemoryFormationDecisionBatchSchema,
    type MemoryFormationDecision,
} from './memory-formation-decisions';
import {
    MEMORY_CURATOR_RECONCILIATION_SYSTEM_PROMPT,
    memoryCuratorReconciliationPrompt,
    type MemoryReconciliationClaim,
    type MemoryReconciliationExistingEntry,
} from './memory-formation-prompts';
import {
    attachMemoryFormationFailedModelUsage,
    memoryFormationFailedModelError,
    MemoryFormationModelOutputError,
    parseMemoryFormationModelJson,
    runMemoryFormationModelCall,
} from './memory-formation-model-output';
import {
    MemoryFormationProviderDispatchAudit,
    memoryFormationAuditedTokenUsage,
} from './memory-formation-provider-dispatch-audit';

export const MEMORY_RECONCILER_AGENT_NAME = 'memory-curator';

/**
 * The reconciliation half of the curator.
 *
 * It runs as a plain `direct` call with **no continuation**, and that is the
 * whole design. Extraction sits on a branch of the conversation and can see
 * everything that was said; reconciliation decides whether to overwrite or
 * retire stored knowledge, and a phase with that power must not be able to
 * re-read the conversation and justify itself from something nobody stated. It
 * sees the extracted claims, the entries a deterministic recall found, and
 * nothing else.
 *
 * Both phases run without a continuation. Extraction receives independently
 * bound, bounded source material and uses the extraction model admitted with
 * the job; reconciliation receives only sanitized claims and graph entries and
 * uses its independently admitted model.
 */
export const MEMORY_RECONCILER_AGENT_CONFIG: AgentConfig = AgentConfigSchema.parse({
    schemaVersion: 2,
    name: MEMORY_RECONCILER_AGENT_NAME,
    identity: {
        description: 'Internal memory reconciler.',
        task: MEMORY_CURATOR_RECONCILIATION_SYSTEM_PROMPT,
    },
    runtime: {
        mode: 'direct',
        limits: {
            maxAttempts: 1,
            maxStructuredOutputBytes: MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
        },
    },
    tools: [],
    requiredIntegrations: [],
    approvalOverrides: {},
    delegation: {
        delegable: false,
        dedupePerParentRun: false,
    },
    workflowCatalog: {visible: []},
    sharedFields: [],
});

export type MemoryFormationReconcileInput = Readonly<{
    job: MemoryFormationJob;
    attempt: number;
    claims: readonly MemoryCandidate[];
    existing: readonly MemoryNode[];
    targetEligibility?: ReadonlyMap<string, Readonly<{
        candidateRefs?: readonly string[];
        sameSlotCandidateRefs?: readonly string[];
        claimSlotDigest?: string | null;
    }>>;
    signal: AbortSignal;
}>;

export type MemoryFormationReconcileResult = Readonly<{
    decisions: readonly MemoryFormationDecision[];
    decisionsJson: string;
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
    tokenUsage: RunTokenUsage | null;
    tokenUsageComplete: boolean;
}>;

@Injectable()
export class MemoryFormationReconcilerService {
    constructor(
        @Inject(LlmExecutorService) private readonly llm: LlmExecutor,
        private readonly credentials: CredentialManagerService,
        private readonly memory: MemoryService,
        @Optional() private readonly history?: MemoryHistoryService,
    ) {}

    async reconcile(
        input: MemoryFormationReconcileInput,
    ): Promise<MemoryFormationReconcileResult> {
        if (input.claims.length === 0) {
            return Object.freeze({
                decisions: Object.freeze([]),
                decisionsJson: JSON.stringify({decisions: []}),
                modelCallCount: 0,
                modelCallCountComplete: true,
                repairCount: 0,
                tokenUsage: null,
                tokenUsageComplete: true,
            });
        }
        const {job} = input;
        const tombstonedRefs = new Set(
            await this.memory.findFormationTombstonedCandidateRefs(
                {
                    claims: input.claims,
                    ...(job.evidenceRegistry === undefined
                        ? {}
                        : {evidenceRegistry: job.evidenceRegistry}),
                },
                {
                    origin: {kind: 'agent', agentName: MEMORY_CURATOR_AGENT_NAME},
                    agentName: MEMORY_CURATOR_AGENT_NAME,
                    userId: job.requestingUserId,
                    teamId: job.teamId,
                    signal: input.signal,
                },
            ),
        );
        const modelClaims = input.claims.filter((claim) => !tombstonedRefs.has(claim.ref));
        if (modelClaims.length === 0) {
            const decisions = input.claims.map((claim): MemoryFormationDecision => ({
                ref: claim.ref,
                action: 'NOOP',
            }));
            return Object.freeze({
                decisions: Object.freeze(decisions),
                decisionsJson: JSON.stringify({decisions}),
                modelCallCount: 0,
                modelCallCountComplete: true,
                repairCount: 0,
                tokenUsage: null,
                tokenUsageComplete: true,
            });
        }
        const credential = await this.credentials.getCredentialForBinding(
            job.source.provider,
            job.requestingUserId,
            {ownerUserId: job.credentialOwnerUserId, source: job.credentialSource},
        );
        if (credential === null) {
            throw new Error('The source LLM credential binding is unavailable.');
        }
        if (
            credential.ownerUserId !== job.credentialOwnerUserId
            || credential.source !== job.credentialSource
        ) {
            throw new MemoryFormationPermanentError(
                'credential_binding_mismatch',
                'The resolved credential does not match the admitted source binding.',
            );
        }
        const credentialValues = [credential.accessToken];
        const modelVisibleExisting = input.existing
            .filter((node) => node.entity !== MEMORY_TOMBSTONE_KIND)
            .filter((node) => isMemoryModelVisibleEntrySafe({
                entity: node.entity,
                id: node.id,
                updatedAt: node.updatedAt,
                observedAt: node.system.observedAt,
                data: node.data,
            }, credentialValues))
            .map((node) => ({...toReconciliationEntry(node),
                ...input.targetEligibility?.get(`${node.entity}\u0000${node.id}`)}))
            .filter((entry) => isMemoryContentSafe(entry, credentialValues));
        const prompt = memoryCuratorReconciliationPrompt({
            claims: modelClaims.map(toReconciliationClaim),
            existing: modelVisibleExisting,
        });
        const dispatchAudit = new MemoryFormationProviderDispatchAudit();
        let result: Awaited<ReturnType<LlmExecutor['run']>>;
        try {
            result = await dispatchAudit.observe((providerBudget) => (
                runMemoryFormationModelCall(
                    'reconciliation',
                    input.signal,
                    () => this.llm.run(prompt, {
                        onMemoryContextDelivery: async () => this.history?.recordFormationDelivery(job, prompt,
                            modelVisibleExisting.map(({entity, id}) => ({entity, id})), 'reconciliation', MEMORY_RECONCILER_AGENT_NAME),
                        agent: MEMORY_RECONCILER_AGENT_NAME,
                        signal: input.signal,
                        systemPrompt: MEMORY_CURATOR_RECONCILIATION_SYSTEM_PROMPT,
                        provider: job.source.provider,
                        // The model comes from the job, never from configuration: it was
                        // resolved at admission and folded into the seed's binding digest.
                        model: job.reconcileModel,
                        maxOutputTokens: MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_TOKENS,
                        responseSchema: MEMORY_FORMATION_DECISION_JSON_SCHEMA as Record<string, unknown>,
                        mode: 'direct',
                        continuation: {kind: 'disabled'},
                        scopeId: `memory-formation:${job.id}:reconcile:${input.attempt}`,
                        userId: job.requestingUserId,
                        accessToken: credential.accessToken,
                        llmCredentialOwnerUserId: credential.ownerUserId,
                        llmCredentialSource: credential.source,
                        teamId: job.teamId,
                        mcpToolNames: [],
                        externalMcpServers: [],
                        mcpAgentConfig: MEMORY_RECONCILER_AGENT_CONFIG,
                        mcpToolGrants: [],
                        mcpToolDefinitions: [],
                        mcpBoundIntegrationCredentials: new Map(),
                        providerBudget,
                    }),
                )
            ));
        } catch (error) {
            const dispatch = dispatchAudit.snapshot();
            throw attachMemoryFormationFailedModelUsage(
                safeReconciliationOutputError(error),
                'reconciliation',
                dispatch.settledTokenUsage,
                dispatch.modelCallCountComplete && dispatch.tokenUsageComplete,
                dispatch.modelCallCount,
                0,
                dispatch.modelCallCountComplete,
            );
        }
        const dispatch = dispatchAudit.snapshot();
        const tokenUsage = result.tokenUsage ?? null;
        const auditedUsage = memoryFormationAuditedTokenUsage(tokenUsage, dispatch);
        try {
            const abortError = reconciliationAbortError(input.signal);
            if (abortError !== null) throw abortError;
            if (
                result.continuation !== undefined
                && result.continuation.kind !== 'none'
            ) {
                throw new MemoryFormationPermanentError(
                    'reconciler_continuation_allocated',
                    'The reconciliation phase must not allocate or inherit a provider conversation.',
                );
            }
            const parsedOutput = parseMemoryFormationModelJson(
                result.output,
                'reconciliation',
                MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
            );
            const parsed = MemoryFormationDecisionBatchSchema.safeParse(parsedOutput);
            if (!parsed.success) {
                throw attachCuratorValidationIssues(
                    new MemoryFormationModelOutputError('reconciliation', 'invalid'),
                    sanitizedCuratorValidationIssues(parsed.error, MEMORY_FORMATION_DECISION_JSON_SCHEMA, {}),
                );
            }
            const decisions = sanitizeDecisions(
                parsed.data.decisions,
                modelClaims,
                modelVisibleExisting,
                credentialValues,
            );
            const modelDecisions = new Map(decisions.map((decision) => [decision.ref, decision]));
            if (modelClaims.some((claim) => !modelDecisions.has(claim.ref))) {
                throw new MemoryFormationModelOutputError('reconciliation', 'invalid');
            }
            const combined = input.claims.flatMap((claim): readonly MemoryFormationDecision[] => {
                if (tombstonedRefs.has(claim.ref)) return [{ref: claim.ref, action: 'NOOP'}];
                const decision = modelDecisions.get(claim.ref);
                return decision === undefined ? [] : [decision];
            });
            return Object.freeze({
                decisions: Object.freeze(combined),
                decisionsJson: JSON.stringify({decisions: combined}),
                modelCallCount: dispatch.modelCallCount,
                modelCallCountComplete: dispatch.modelCallCountComplete,
                repairCount: 0,
                tokenUsage: auditedUsage.tokenUsage,
                tokenUsageComplete: auditedUsage.tokenUsageComplete,
            });
        } catch (error) {
            throw attachMemoryFormationFailedModelUsage(
                reconciliationAbortError(input.signal)
                    ?? safeReconciliationOutputError(error),
                'reconciliation',
                auditedUsage.tokenUsage,
                auditedUsage.tokenUsageComplete,
                dispatch.modelCallCount,
                0,
                dispatch.modelCallCountComplete,
            );
        }
    }
}

function safeReconciliationOutputError(error: unknown): Error {
    const underlying = memoryFormationFailedModelError(error);
    if (underlying instanceof MemoryFormationPermanentError) return underlying;
    if (underlying instanceof MemoryFormationModelOutputError) return underlying;
    return new MemoryFormationModelOutputError('reconciliation', 'invalid');
}

function reconciliationAbortError(signal: AbortSignal): Error | null {
    if (!signal.aborted) return null;
    return signal.reason instanceof Error
        ? signal.reason
        : new Error('Memory formation model call was aborted.');
}

function sanitizeDecisions(
    decisions: readonly MemoryFormationDecision[],
    claims: readonly MemoryCandidate[],
    existing: readonly MemoryReconciliationExistingEntry[],
    credentialValues: readonly string[],
): MemoryFormationDecision[] {
    const claimsByRef = new Map(claims.map((claim) => [claim.ref, claim]));
    const existingByKey = new Map(
        existing.map((entry) => [`${entry.entity}\u0000${entry.id}`, entry]),
    );
    const seen = new Set<string>();
    const sanitized: MemoryFormationDecision[] = [];
    for (const decision of decisions) {
        const claim = claimsByRef.get(decision.ref);
        if (claim === undefined || seen.has(decision.ref)) continue;
        if (!isMemoryContentSafe({ref: decision.ref, action: decision.action}, credentialValues)) {
            continue;
        }
        const explanation = decision.explanation !== null
            && decision.explanation !== undefined
            && isMemoryContentSafe(decision.explanation, credentialValues)
            ? decision.explanation
            : undefined;
        if (decision.action !== 'ADD' && decision.target !== null && decision.target !== undefined) {
            const target = existingByKey.get(`${decision.target.entity}\u0000${decision.target.id}`);
            const allowed = decision.action === 'NOOP' ? target?.sameSlotCandidateRefs : target?.candidateRefs;
            if (allowed !== undefined && !allowed.includes(claim.ref)) {
                sanitized.push({ref: claim.ref, action: 'ADD'});
                seen.add(claim.ref);
                continue;
            }
        }
        if (decision.action === 'ADD') {
            const requestedSource = decision.slotSource;
            const source = requestedSource === null || requestedSource === undefined
                ? undefined
                : existingByKey.get(`${requestedSource.entity}\u0000${requestedSource.id}`);
            if (requestedSource !== null && requestedSource !== undefined && (
                source === undefined
                || source.entity !== claim.entity
                || source.candidateRefs?.includes(claim.ref) !== true
                || !source.attribute?.trim()
                || !source.claimSlotDigest
                || !claim.attribute?.trim()
                || claim.subject === undefined
                || claim.scalar?.operation === 'increment'
                || (decision.target !== null && decision.target !== undefined)
                || !isMemoryContentSafe(requestedSource, credentialValues)
            )) {
                throw new MemoryFormationModelOutputError('reconciliation', 'invalid');
            }
            sanitized.push({
                ref: decision.ref,
                action: 'ADD',
                ...(source === undefined ? {} : {slotSource: {entity: source.entity, id: source.id}}),
                ...(explanation === undefined ? {} : {explanation}),
            });
            seen.add(decision.ref);
            continue;
        }
        if (decision.action === 'NOOP') {
            const requested = decision.target;
            const target = requested === null || requested === undefined
                ? undefined
                : existingByKey.get(`${requested.entity}\u0000${requested.id}`);
            sanitized.push({
                ref: decision.ref,
                action: 'NOOP',
                ...(target === undefined || target.entity !== claim.entity
                    ? {}
                    : {target: {entity: target.entity, id: target.id}}),
                ...(explanation === undefined ? {} : {explanation}),
            });
            seen.add(decision.ref);
            continue;
        }
        const requested = decision.target;
        if (requested === null || requested === undefined) continue;
        if (!isMemoryContentSafe(requested, credentialValues)) continue;
        const target = existingByKey.get(`${requested.entity}\u0000${requested.id}`);
        if (target === undefined) continue;
        if (decision.action === 'UPDATE' && target.entity !== claim.entity) {
            sanitized.push({
                ref: decision.ref,
                action: 'ADD',
                ...(explanation === undefined ? {} : {explanation}),
            });
            seen.add(decision.ref);
            continue;
        }
        sanitized.push({
            ref: decision.ref,
            action: decision.action,
            target: {entity: target.entity, id: target.id},
            reason: decision.reason,
            ...(explanation === undefined ? {} : {explanation}),
        });
        seen.add(decision.ref);
    }
    return sanitized;
}

/**
 * The one-line form of a claim the reconciler is shown.
 *
 * It is built from the candidate payload rather than from the entity's
 * `searchable` list because the reconciler has no store: the claim it compares
 * has not been written yet and has no node to read fields from.
 */
export function toReconciliationClaim(claim: MemoryCandidate): MemoryReconciliationClaim {
    return {
        ref: claim.ref,
        entity: claim.entity,
        summary: summarizePayload(claim.data),
        attribute: claim.attribute ?? null,
        scalar: claim.scalar ?? null,
        ...(claim.subject === undefined ? {} : {subject: claim.subject}),
    };
}

export function summarizePayload(
    data: Readonly<Record<string, unknown>>,
    maxLength = 600,
): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(data)) {
        if (value === null || value === undefined) continue;
        const rendered = typeof value === 'string'
            ? value
            : Array.isArray(value)
                ? value.filter((entry) => typeof entry === 'string').join(', ')
                : typeof value === 'number' || typeof value === 'boolean'
                    ? String(value)
                    : '';
        const trimmed = rendered.replace(/\s+/gu, ' ').trim();
        if (trimmed.length === 0) continue;
        parts.push(`${key}=${trimmed}`);
    }
    const joined = parts.join('; ');
    return joined.length > maxLength ? `${joined.slice(0, maxLength - 1)}…` : joined;
}

/** The bounded, model-visible form of an existing graph entry. */
export function toReconciliationEntry(node: MemoryNode): MemoryReconciliationExistingEntry {
    return {
        entity: node.entity,
        id: node.id,
        source: node.system.sourceKind ?? 'unknown',
        observedAt: node.system.observedAt,
        updatedAt: node.updatedAt,
        summary: summarizePayload(node.data),
        attribute: node.system.claimAttribute,
        normalizedScalar: node.system.normalizedScalar,
    };
}

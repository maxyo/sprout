import {Inject, Injectable} from '@nestjs/common';
import {z} from 'zod';
import {AgentConfigSchema, type AgentConfig} from '../../agent-configs/schemas/agent-config.schema';
import {LlmExecutorService} from '../../agents/llm/llm-executor.service';
import type {
    LlmExecutor,
    LlmRunResult,
} from '../../agents/llm/contracts/executor.types';
import {CredentialManagerService} from '../../identity/auth/credential-manager.service';
import {MemoryEntityRegistryService} from '../memory-entity-registry.service';
import {MemoryService} from '../memory.service';
import type {MemoryCandidateBatch} from '../memory-candidate';
import type {MemoryNodeRef} from '../memory.contracts';
import {restrictMemoryGraphDefinitions} from '../memory-graph-definitions';
import {compileMemoryCandidateContract} from '../memory-candidate-compiler';
import type {MemoryGraphDefinitions} from '../memory-graph-definitions';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';
import {
    MEMORY_CURATOR_AGENT_NAME,
    MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS,
    MEMORY_FORMATION_MAX_CANDIDATES,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
    type MemoryFormationJob,
} from './memory-formation.contracts';
import {
    assertMemoryCandidateBodiesMatchContract,
    normalizeAndFilterMemoryCandidates,
    parseCuratorWireOutput,
    serializeMemoryCandidateBatch,
} from './memory-formation-candidates';
import {
    MEMORY_CURATOR_CONSOLIDATION_SYSTEM_PROMPT,
    MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
    memoryCuratorExtractionPrompt,
    memoryCuratorRepairPrompt,
} from './memory-formation-prompts';
import {
    attachMemoryFormationFailedModelUsage,
    isMemoryFormationTokenUsageComplete,
    memoryFormationFailedModelError,
    MemoryFormationModelOutputError,
    runMemoryFormationModelCall,
} from './memory-formation-model-output';
import {
    compileMemoryFormationWireContract,
    MemoryFormationWireContractError,
} from './memory-formation-wire-contract';
import {resolveMemoryFormationCalendarDates} from './memory-formation-relative-time';
import {
    attachCuratorValidationIssues,
    isRepairableCuratorOutputError,
    mergeMemoryFormationTokenUsage,
    sanitizedCuratorValidationIssues,
} from './memory-formation-curator-repair';
import {
    MemoryFormationProviderDispatchAudit,
    memoryFormationAuditedTokenUsage,
    type MemoryFormationProviderDispatchSnapshot,
} from './memory-formation-provider-dispatch-audit';

const MEMORY_CURATOR_SYSTEM_PROMPT = MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT;

export const MEMORY_CURATOR_AGENT_CONFIG: AgentConfig = AgentConfigSchema.parse({
    schemaVersion: 2,
    name: MEMORY_CURATOR_AGENT_NAME,
    identity: {
        description: 'Internal memory curator.',
        task: MEMORY_CURATOR_SYSTEM_PROMPT,
    },
    runtime: {
        mode: 'direct',
        limits: {
            maxAttempts: 1,
            maxStructuredOutputBytes: MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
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

export type MemoryFormationCuratorResult = Readonly<{
    candidatesJson: string;
    candidateCount: number;
    droppedCandidateCount: number;
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
    tokenUsage: RunTokenUsage | null;
    tokenUsageComplete: boolean;
}>;

export class MemoryFormationPermanentError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
        this.name = 'MemoryFormationPermanentError';
    }
}

@Injectable()
export class MemoryFormationCuratorService {
    constructor(
        @Inject(LlmExecutorService) private readonly llm: LlmExecutor,
        private readonly credentials: CredentialManagerService,
        private readonly definitions: MemoryEntityRegistryService,
        @Inject(MemoryService) private readonly memory: Pick<MemoryService, 'findExistingSubjectRefsForFormation'>,
    ) {}

    async curate(
        job: MemoryFormationJob,
        attempt: number,
        signal: AbortSignal,
    ): Promise<MemoryFormationCuratorResult> {
        const current = this.currentContract(job);
        const contract = current.contract;
        if (contract.memoryDefinitionDigest !== job.memoryDefinitionDigest) {
            throw new MemoryFormationPermanentError(
                'memory_definition_changed',
                'Memory definitions changed after the formation job was admitted.',
            );
        }
        let wireContract: ReturnType<typeof compileMemoryFormationWireContract>;
        try {
            wireContract = compileMemoryFormationWireContract(current.definitions, {
                maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
                maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
            });
        } catch (error) {
            if (!(error instanceof MemoryFormationWireContractError)) throw error;
            throw new MemoryFormationPermanentError(
                'memory_formation_wire_contract_invalid',
                error.message,
            );
        }
        const credential = await this.credentials.getCredentialForBinding(
            job.source.provider,
            job.requestingUserId,
            {
                ownerUserId: job.credentialOwnerUserId,
                source: job.credentialSource,
            },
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
        const sourceMaterial = job.sourceMaterial;
        if (sourceMaterial === null) {
            throw new MemoryFormationPermanentError(
                'source_material_unavailable',
                'The formation job has no source material.',
            );
        }
        const attemptScopeId = `memory-formation:${job.id}:attempt:${attempt}`;
        const systemPrompt = job.jobKind === 'consolidation'
            ? MEMORY_CURATOR_CONSOLIDATION_SYSTEM_PROMPT
            : MEMORY_CURATOR_SYSTEM_PROMPT;
        const extractionPrompt = memoryCuratorExtractionPrompt(
            MEMORY_FORMATION_MAX_CANDIDATES,
            sourceMaterial,
            job.evidenceRegistry,
            job.jobKind,
            wireContract.entityCatalog,
        );
        const dispatchAudit = new MemoryFormationProviderDispatchAudit();
        const callModel = (prompt: string, scopeId: string): Promise<LlmRunResult> => (
            dispatchAudit.observe((providerBudget) => runMemoryFormationModelCall(
                'curator',
                signal,
                () => this.llm.run(prompt, {
                    agent: MEMORY_CURATOR_AGENT_NAME,
                    signal,
                    systemPrompt,
                    provider: job.source.provider,
                    model: job.extractionModel,
                    maxOutputTokens: MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS,
                    responseSchema: wireContract.jsonSchema as Record<string, unknown>,
                    responseContract: wireContract.responseContract,
                    mode: 'direct',
                    scopeId,
                    userId: job.requestingUserId,
                    continuation: {kind: 'disabled'},
                    accessToken: credential.accessToken,
                    llmCredentialOwnerUserId: credential.ownerUserId,
                    llmCredentialSource: credential.source,
                    teamId: job.teamId,
                    mcpToolNames: [],
                    externalMcpServers: [],
                    mcpAgentConfig: MEMORY_CURATOR_AGENT_CONFIG,
                    mcpToolGrants: [],
                    mcpToolDefinitions: [],
                    mcpBoundIntegrationCredentials: new Map(),
                    providerBudget,
                }),
            ))
        );
        let result: LlmRunResult;
        try {
            result = await callModel(extractionPrompt, attemptScopeId);
        } catch (error) {
            const dispatch = dispatchAudit.snapshot();
            throw attachCuratorFailureUsage(
                safeCuratorOutputError(error),
                dispatch.settledTokenUsage,
                dispatch.modelCallCountComplete && dispatch.tokenUsageComplete,
                dispatch.modelCallCount,
                0,
                dispatch.modelCallCountComplete,
            );
        }
        const firstDispatch = dispatchAudit.snapshot();
        const firstAuditedUsage = memoryFormationAuditedTokenUsage(
            result.tokenUsage ?? null,
            firstDispatch,
        );
        try {
            assertNoCuratorContinuation(result);
        } catch (error) {
            throw attachCuratorFailureUsage(
                safeCuratorOutputError(error),
                firstAuditedUsage.tokenUsage,
                firstAuditedUsage.tokenUsageComplete,
                firstDispatch.modelCallCount,
                0,
                firstDispatch.modelCallCountComplete,
            );
        }
        try {
            return await curatorResult(
                contract,
                wireContract,
                (batch) => this.assertSubjectReferences(job, batch, signal),
                result,
                [credential.accessToken],
                job.evidenceRegistry,
                sourceMaterial,
                authorizedEvidenceRefs(sourceMaterial),
                firstDispatch,
                0,
            );
        } catch (error) {
            const firstUsage = firstAuditedUsage.tokenUsage;
            const firstUsageComplete = firstAuditedUsage.tokenUsageComplete;
            const abortError = formationAbortError(signal);
            if (abortError !== null) {
                throw attachCuratorFailureUsage(
                    abortError,
                    firstUsage,
                    firstUsageComplete,
                    firstDispatch.modelCallCount,
                    0,
                    firstDispatch.modelCallCountComplete,
                );
            }
            if (!isRepairableCuratorOutputError(error)) {
                throw attachCuratorFailureUsage(
                    safeCuratorOutputError(error),
                    firstUsage,
                    firstUsageComplete,
                    firstDispatch.modelCallCount,
                    0,
                    firstDispatch.modelCallCountComplete,
                );
            }
            const issues = sanitizedCuratorValidationIssues(
                error,
                contract.jsonSchema,
                wireContract.jsonSchema,
            );
            let repaired: LlmRunResult;
            try {
                repaired = await callModel(
                    memoryCuratorRepairPrompt(extractionPrompt, issues),
                    `${attemptScopeId}:repair:1`,
                );
            } catch (repairCallError) {
                const repairAbortError = formationAbortError(signal);
                const dispatch = dispatchAudit.snapshot();
                const failureUsage = dispatch.settledTokenUsage ?? firstUsage;
                throw attachCuratorFailureUsage(
                    repairAbortError ?? attachCuratorValidationIssues(
                        safeCuratorOutputError(repairCallError),
                        issues,
                    ),
                    failureUsage,
                    firstUsageComplete
                        && dispatch.modelCallCountComplete
                        && dispatch.tokenUsageComplete
                        && (
                            dispatch.modelCallCount === firstDispatch.modelCallCount
                            || isMemoryFormationTokenUsageComplete(failureUsage)
                        ),
                    dispatch.modelCallCount,
                    1,
                    dispatch.modelCallCountComplete,
                );
            }
            const combinedDispatch = dispatchAudit.snapshot();
            const combinedUsage = mergeMemoryFormationTokenUsage(
                result.tokenUsage ?? null,
                repaired.tokenUsage ?? null,
            );
            const combinedAuditedUsage = memoryFormationAuditedTokenUsage(
                combinedUsage,
                combinedDispatch,
            );
            const effectiveCombinedUsage = combinedAuditedUsage.tokenUsage;
            const combinedUsageComplete = firstUsageComplete
                && combinedAuditedUsage.tokenUsageComplete;
            try {
                assertNoCuratorContinuation(repaired);
            } catch (continuationError) {
                throw attachCuratorFailureUsage(
                    safeCuratorOutputError(continuationError),
                    effectiveCombinedUsage,
                    combinedUsageComplete,
                    combinedDispatch.modelCallCount,
                    1,
                    combinedDispatch.modelCallCountComplete,
                );
            }
            try {
                return await curatorResult(
                    contract,
                    wireContract,
                    (batch) => this.assertSubjectReferences(job, batch, signal),
                    repaired,
                    [credential.accessToken],
                    job.evidenceRegistry,
                    sourceMaterial,
                    authorizedEvidenceRefs(sourceMaterial),
                    combinedDispatch,
                    1,
                    result.tokenUsage ?? null,
                    firstUsageComplete,
                );
            } catch (repairError) {
                const repairAbortError = formationAbortError(signal);
                throw attachCuratorFailureUsage(
                    repairAbortError ?? safeCuratorValidationError(
                        repairError,
                        contract.jsonSchema,
                        wireContract.jsonSchema,
                    ),
                    effectiveCombinedUsage,
                    combinedUsageComplete,
                    combinedDispatch.modelCallCount,
                    1,
                    combinedDispatch.modelCallCountComplete,
                );
            }
        }
    }

    currentDefinitionDigest(job: MemoryFormationJob): string {
        return this.currentContract(job).contract.memoryDefinitionDigest;
    }

    private async assertSubjectReferences(
        job: MemoryFormationJob,
        batch: MemoryCandidateBatch,
        signal: AbortSignal,
    ): Promise<void> {
        const refs = batch.candidates.flatMap((candidate) => candidate.subject?.kind === 'refs'
            ? candidate.subject.refs.filter((ref): ref is MemoryNodeRef => typeof ref !== 'string' && !('candidateRef' in ref))
            : []);
        if (refs.length === 0) return;
        const existing = await this.memory.findExistingSubjectRefsForFormation(refs, {
            origin: {kind: 'agent', agentName: MEMORY_CURATOR_AGENT_NAME},
            agentName: MEMORY_CURATOR_AGENT_NAME,
            userId: job.requestingUserId,
            teamId: job.teamId,
            parentRunId: job.sourceRunId,
            signal,
        });
        const keys = new Set(existing.map((ref) => JSON.stringify([ref.entity, ref.id])));
        const issues: z.core.$ZodIssue[] = [];
        batch.candidates.forEach((candidate, candidateIndex) => {
            if (candidate.subject?.kind !== 'refs') return;
            candidate.subject.refs.forEach((ref, refIndex) => {
                if (typeof ref === 'string' || 'candidateRef' in ref || keys.has(JSON.stringify([ref.entity, ref.id]))) return;
                issues.push({
                    code: 'custom',
                    path: ['candidates', candidateIndex, 'subject', 'refs', refIndex],
                    message: 'A concrete subject must reference an existing current memory node.',
                });
            });
        });
        if (issues.length > 0) throw new z.ZodError(issues);
    }

    private currentContract(job: MemoryFormationJob): Readonly<{
        definitions: MemoryGraphDefinitions;
        contract: ReturnType<typeof compileMemoryCandidateContract>;
    }> {
        const memoryPolicy = job.formationPolicy;
        if (!memoryPolicy.enabled) {
            throw new MemoryFormationPermanentError(
                'source_agent_formation_disabled',
                'The source run did not permit automatic memory formation.',
            );
        }
        const definitions = restrictMemoryGraphDefinitions(
            this.definitions.collect(),
            memoryPolicy.entities ?? undefined,
        );
        return Object.freeze({
            definitions,
            contract: compileMemoryCandidateContract(definitions, {
                maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
                maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
                sourceReferences: true,
            }),
        });
    }
}

async function curatorResult(
    contract: ReturnType<typeof compileMemoryCandidateContract>,
    wireContract: ReturnType<typeof compileMemoryFormationWireContract>,
    validateSubjectReferences: (batch: MemoryCandidateBatch) => Promise<void>,
    result: LlmRunResult,
    secretValues: readonly string[],
    evidenceRegistry: MemoryFormationJob['evidenceRegistry'],
    sourceMaterial: NonNullable<MemoryFormationJob['sourceMaterial']>,
    authorizedEvidence: ReadonlySet<string>,
    dispatch: MemoryFormationProviderDispatchSnapshot,
    repairCount: number,
    previousTokenUsage: RunTokenUsage | null = null,
    previousTokenUsageComplete = true,
): Promise<MemoryFormationCuratorResult> {
    const decoded = wireContract.parse(parseCuratorWireOutput(result.output));
    const calendarResolved = resolveMemoryFormationCalendarDates({
        batch: decoded,
        sourceMaterial,
        evidenceRegistry,
    });
    assertMemoryCandidateBodiesMatchContract(contract, calendarResolved);
    await validateSubjectReferences(calendarResolved);
    const filtered = normalizeAndFilterMemoryCandidates(
        contract,
        calendarResolved,
        secretValues,
        evidenceRegistry,
        authorizedEvidence,
    );
    const currentTokenUsage = result.tokenUsage ?? null;
    const tokenUsage = mergeMemoryFormationTokenUsage(
        previousTokenUsage,
        currentTokenUsage,
    );
    const auditedUsage = memoryFormationAuditedTokenUsage(tokenUsage, dispatch);
    return Object.freeze({
        candidatesJson: serializeMemoryCandidateBatch(filtered.batch),
        candidateCount: filtered.batch.candidates.length,
        droppedCandidateCount: filtered.droppedCandidateCount,
        modelCallCount: dispatch.modelCallCount,
        modelCallCountComplete: dispatch.modelCallCountComplete,
        repairCount,
        tokenUsage: auditedUsage.tokenUsage,
        tokenUsageComplete: previousTokenUsageComplete
            && auditedUsage.tokenUsageComplete,
    });
}

function authorizedEvidenceRefs(
    sourceMaterial: NonNullable<MemoryFormationJob['sourceMaterial']>,
): ReadonlySet<string> {
    return new Set(sourceMaterial.messages.flatMap(({evidenceRefs}) => evidenceRefs));
}

function assertNoCuratorContinuation(result: LlmRunResult): void {
    if (result.continuation === undefined || result.continuation.kind === 'none') return;
    throw new MemoryFormationPermanentError(
        'curator_continuation_allocated',
        'The extraction phase must not allocate or inherit a provider conversation.',
    );
}

function safeCuratorOutputError(error: unknown): Error {
    const underlying = memoryFormationFailedModelError(error);
    if (underlying instanceof MemoryFormationPermanentError) return underlying;
    if (underlying instanceof MemoryFormationModelOutputError) return underlying;
    return new MemoryFormationModelOutputError('curator', 'invalid');
}

function safeCuratorValidationError(
    error: unknown,
    canonicalSchema: Readonly<Record<string, unknown>>,
    wireSchema: Readonly<Record<string, unknown>>,
): Error {
    const safe = safeCuratorOutputError(error);
    return isRepairableCuratorOutputError(error)
        ? attachCuratorValidationIssues(
            safe,
            sanitizedCuratorValidationIssues(error, canonicalSchema, wireSchema),
        )
        : safe;
}

function attachCuratorFailureUsage(
    error: Error,
    tokenUsage: RunTokenUsage | null,
    tokenUsageComplete = isMemoryFormationTokenUsageComplete(tokenUsage),
    modelCallCount = 0,
    repairCount = 0,
    modelCallCountComplete = false,
): Error {
    return attachMemoryFormationFailedModelUsage(
        error,
        'curator',
        tokenUsage,
        tokenUsageComplete,
        modelCallCount,
        repairCount,
        modelCallCountComplete,
    );
}

function formationAbortError(signal: AbortSignal): Error | null {
    if (!signal.aborted) return null;
    return signal.reason instanceof Error
        ? signal.reason
        : new Error('Memory formation model call was aborted.');
}

export function isPermanentMemoryFormationError(
    error: unknown,
): error is MemoryFormationPermanentError {
    return error instanceof MemoryFormationPermanentError;
}

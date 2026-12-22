import {Injectable, Logger, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {z} from 'zod';
import type {AgentRunStatus} from '../../../../shared/contracts/app.types';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import {
    ContinuationIdSchema,
    ContinuationOutcomeSchema,
    type ContinuationOutcome,
} from '../continuations/continuation.contracts';
import {LlmContinuationStore} from './llm-continuation.store';
import type {LlmContinuationExpiryPolicy} from './llm-continuation.types';
import {
    AgentConversationBindingRepository,
    AgentConversationFenceError,
    type AgentConversationBindingKey,
    type AgentConversationBindingRecord,
    type AgentConversationLease,
} from './agent-conversation-binding.repository';

export const AGENT_CONVERSATION_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1_000;
export const AGENT_CONVERSATION_LEASE_MS = 5 * 60 * 1_000;
export const ASSISTANT_AGENT_NAME = 'assistant' as const;
export const WORKFLOW_MASTER_AGENT_NAME = 'workflow-master' as const;
export const AGENT_CONVERSATION_BINDING_REVOKED_EVENT = 'agent.conversation.binding.revoked' as const;
const AGENT_CONVERSATION_LEASE_RENEW_INTERVAL_MS = 60 * 1_000;
const NO_TEAM_KEY = 'personal';

const PrincipalUserIdSchema = z.string().trim().min(1).max(256);
const TeamIdSchema = z.string().trim().min(1).max(256).nullable().optional();
const BindingIdSchema = z.uuid();

const AgentConversationSessionKeySchema = z.strictObject({
    callerAgent: z.literal(ASSISTANT_AGENT_NAME),
    principalUserId: PrincipalUserIdSchema,
    teamId: TeamIdSchema,
    targetAgent: z.literal(WORKFLOW_MASTER_AGENT_NAME),
});

export type AgentConversationSessionKey = z.input<typeof AgentConversationSessionKeySchema>;

export type AgentConversationBindingRef = Readonly<{
    id: string;
    revision: number;
    expiresAt: Date;
}>;

export type AgentConversationBindingRevokedEvent = Readonly<{
    bindingId: string;
    reason: 'reset' | 'expired' | 'incompatible';
}>;

export type AgentConversationRunContext = Readonly<{
    binding: AgentConversationBindingRef;
    headContinuationId: string | null;
    scopeId: string;
    expiryPolicy: LlmContinuationExpiryPolicy;
}>;

export type AgentConversationRunResult = Readonly<{
    status: AgentRunStatus;
    sessionId: string | null;
    continuation: ContinuationOutcome;
    failureKind?: 'structured_output' | 'continuation_compatibility';
}>;

export class AgentConversationBindingUnavailableError extends Error {
    readonly code = 'agent_conversation_binding_unavailable' as const;

    constructor() {
        super('The agent conversation binding is unavailable or stale.');
        this.name = AgentConversationBindingUnavailableError.name;
    }
}

@Injectable()
export class AgentConversationSessionService {
    private readonly logger = new Logger(AgentConversationSessionService.name);

    constructor(
        private readonly bindings: AgentConversationBindingRepository,
        private readonly continuations: LlmContinuationStore,
        @Optional()
        private readonly events?: EventEmitter2,
    ) {}

    async run<T extends AgentConversationRunResult>(
        rawKey: AgentConversationSessionKey,
        execute: (context: AgentConversationRunContext) => Promise<T>,
    ): Promise<T> {
        const key = normalizeBindingKey(rawKey);
        return this.runAttempt(key, execute, true);
    }

    private async runAttempt<T extends AgentConversationRunResult>(
        key: AgentConversationBindingKey,
        execute: (context: AgentConversationRunContext) => Promise<T>,
        retryIncompatibleHead: boolean,
    ): Promise<T> {
        const lease = await this.acquireLease(key);
        if (lease.displacedBindingId !== null) {
            this.emitRevoked(lease.displacedBindingId, 'expired');
        }
        const heartbeat = this.startHeartbeat(lease);
        let result: T;
        try {
            result = await execute({
                binding: bindingRefFromLease(lease),
                headContinuationId: lease.headContinuationId,
                scopeId: workflowMasterConversationScopeId(lease.bindingId),
                expiryPolicy: {
                    mode: 'sliding',
                    ttlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
                },
            });
        } catch (error) {
            await heartbeat.stop();
            await this.bindings.releaseLease(lease).catch(() => false);
            throw error;
        }
        await heartbeat.stop();
        if (heartbeat.error !== null) {
            await revokeReturnedContinuation(result, lease, this.continuations);
            await this.bindings.releaseLease(lease).catch(() => false);
            throw heartbeat.error;
        }
        if (result.status !== 'completed') {
            await revokeReturnedContinuation(result, lease, this.continuations);
            if (
                retryIncompatibleHead
                && lease.headContinuationId !== null
                && result.failureKind === 'continuation_compatibility'
            ) {
                await this.retireIncompatibleBinding(lease);
                return this.runAttempt(key, execute, false);
            }
            const released = await this.bindings.releaseLease(lease);
            if (!released) throw new AgentConversationFenceError(lease.bindingId);
            return result;
        }
        let continuationId: string;
        try {
            continuationId = validatedContinuationId(result, lease.headContinuationId);
        } catch (error) {
            await revokeReturnedContinuation(result, lease, this.continuations);
            await this.bindings.releaseLease(lease).catch(() => false);
            throw error;
        }
        const now = new Date();
        try {
            await this.bindings.advanceHead(
                lease,
                continuationId,
                now,
                new Date(now.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
            );
        } catch (error) {
            await this.continuations.revoke(continuationId).catch(() => undefined);
            await this.bindings.releaseLease(lease).catch(() => false);
            throw error;
        }
        return result;
    }

    private async retireIncompatibleBinding(lease: AgentConversationLease): Promise<void> {
        try {
            await this.bindings.transaction(async (manager) => {
                if (lease.headContinuationId !== null) {
                    await this.continuations.revoke(lease.headContinuationId, {manager});
                }
                const deleted = await this.bindings.deleteLeased(lease, new Date(), manager);
                if (!deleted) throw new AgentConversationFenceError(lease.bindingId);
            });
        } catch (error) {
            await this.bindings.releaseLease(lease).catch(() => false);
            throw error;
        }
        this.logger.warn(`Rotated incompatible agent conversation binding ${lease.bindingId}.`);
        this.emitRevoked(lease.bindingId, 'incompatible');
    }

    async resolveActiveBinding(
        rawKey: AgentConversationSessionKey,
    ): Promise<AgentConversationBindingRef | null> {
        const record = await this.bindings.findActive(normalizeBindingKey(rawKey), new Date());
        return record === null ? null : bindingRefFromRecord(record);
    }

    async assertActiveBinding(
        rawKey: AgentConversationSessionKey & Readonly<{
            bindingId: string;
            revision?: number;
        }>,
    ): Promise<AgentConversationBindingRef> {
        const bindingId = BindingIdSchema.parse(rawKey.bindingId);
        const revision = rawKey.revision === undefined
            ? undefined
            : z.number().int().nonnegative().parse(rawKey.revision);
        const key = normalizeBindingKey({
            callerAgent: rawKey.callerAgent,
            principalUserId: rawKey.principalUserId,
            teamId: rawKey.teamId,
            targetAgent: rawKey.targetAgent,
        });
        const record = await this.bindings.findById(bindingId);
        if (
            record === null
            || record.expiresAt <= new Date()
            || !sameBindingKey(record, key)
            || (revision !== undefined && record.revision !== revision)
        ) {
            throw new AgentConversationBindingUnavailableError();
        }
        return bindingRefFromRecord(record);
    }

    async assertBoundInvocation(
        rawKey: AgentConversationSessionKey,
        scopeId: string | null | undefined,
    ): Promise<AgentConversationBindingRef> {
        const binding = await this.resolveActiveBinding(rawKey);
        if (
            binding === null
            || scopeId !== workflowMasterConversationScopeId(binding.id)
        ) {
            throw new AgentConversationBindingUnavailableError();
        }
        return binding;
    }

    async reset(rawKey: AgentConversationSessionKey): Promise<boolean> {
        const key = normalizeBindingKey(rawKey);
        const existing = await this.bindings.findActive(key, new Date());
        if (existing === null) return false;
        const lease = await this.acquireLease(key);
        if (lease.displacedBindingId !== null) {
            this.emitRevoked(lease.displacedBindingId, 'expired');
        }
        let reset: boolean;
        try {
            reset = await this.bindings.transaction(async (manager) => {
                if (lease.headContinuationId !== null) {
                    await this.continuations.revoke(lease.headContinuationId, {manager});
                }
                const deleted = await this.bindings.deleteLeased(lease, new Date(), manager);
                if (!deleted) throw new AgentConversationFenceError(lease.bindingId);
                return true;
            });
        } catch (error) {
            await this.bindings.releaseLease(lease).catch(() => false);
            throw error;
        }
        if (reset) this.emitRevoked(lease.bindingId, 'reset');
        return reset;
    }

    async cleanupExpired(input: {now: Date; limit: number}): Promise<number> {
        const limit = Math.max(0, Math.min(Math.trunc(input.limit), 1_000));
        if (limit === 0) return 0;
        const removedBindingIds = await this.bindings.transaction(async (manager) => {
            const expired = await this.bindings.findExpired(input.now, limit, manager);
            const removed: string[] = [];
            for (const binding of expired) {
                const deleted = await this.bindings.deleteExpired(binding, input.now, manager);
                if (!deleted) continue;
                if (binding.headContinuationId !== null) {
                    await this.continuations.revoke(binding.headContinuationId, {manager});
                }
                removed.push(binding.id);
            }
            return removed;
        });
        for (const bindingId of removedBindingIds) this.emitRevoked(bindingId, 'expired');
        return removedBindingIds.length;
    }

    private acquireLease(key: AgentConversationBindingKey): Promise<AgentConversationLease> {
        return this.bindings.transaction(async (manager) => {
            const lease = await this.bindings.acquire({
                ...key,
                now: new Date(),
                leaseMs: AGENT_CONVERSATION_LEASE_MS,
                sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
            }, manager);
            if (lease.displacedContinuationId !== null) {
                await this.continuations.revoke(lease.displacedContinuationId, {manager});
            }
            return lease;
        });
    }

    private startHeartbeat(lease: AgentConversationLease): LeaseHeartbeat {
        let stopped = false;
        let error: Error | null = null;
        let renewal = Promise.resolve();
        const timer = setInterval(() => {
            renewal = renewal.then(async () => {
                if (stopped || error !== null) return;
                try {
                    await this.bindings.renewLease(
                        lease,
                        new Date(),
                        AGENT_CONVERSATION_LEASE_MS,
                    );
                } catch (caught) {
                    error = caught instanceof Error
                        ? caught
                        : new AgentConversationFenceError(lease.bindingId);
                }
            });
        }, AGENT_CONVERSATION_LEASE_RENEW_INTERVAL_MS);
        timer.unref();
        return {
            get error() {
                return error;
            },
            async stop() {
                stopped = true;
                clearInterval(timer);
                await renewal;
            },
        };
    }

    private emitRevoked(bindingId: string, reason: AgentConversationBindingRevokedEvent['reason']): void {
        try {
            this.events?.emit(AGENT_CONVERSATION_BINDING_REVOKED_EVENT, {
                bindingId,
                reason,
            } satisfies AgentConversationBindingRevokedEvent);
        } catch (error) {
            this.logger.warn(
                `Agent conversation binding event failed for ${bindingId}: ${toErrorMessage(error)}`,
            );
        }
    }
}

type LeaseHeartbeat = Readonly<{
    error: Error | null;
    stop(): Promise<void>;
}>;

function normalizeBindingKey(raw: AgentConversationSessionKey): AgentConversationBindingKey {
    const parsed = AgentConversationSessionKeySchema.parse(raw);
    return {
        callerAgent: parsed.callerAgent,
        principalUserId: parsed.principalUserId,
        teamKey: normalizeTeamKey(parsed.teamId),
        targetAgent: parsed.targetAgent,
    };
}

function bindingRefFromLease(lease: AgentConversationLease): AgentConversationBindingRef {
    return Object.freeze({
        id: lease.bindingId,
        revision: lease.revision,
        expiresAt: new Date(lease.expiresAt),
    });
}

function bindingRefFromRecord(record: AgentConversationBindingRecord): AgentConversationBindingRef {
    return Object.freeze({
        id: record.id,
        revision: record.revision,
        expiresAt: new Date(record.expiresAt),
    });
}

function sameBindingKey(
    record: AgentConversationBindingRecord,
    key: AgentConversationBindingKey,
): boolean {
    return record.callerAgent === key.callerAgent
        && record.principalUserId === key.principalUserId
        && record.teamKey === key.teamKey
        && record.targetAgent === key.targetAgent;
}

function validatedContinuationId(
    result: AgentConversationRunResult,
    sourceContinuationId: string | null,
): string {
    if (result.sessionId === null) {
        throw new Error('Managed conversation did not persist a continuation head.');
    }
    const continuation = ContinuationOutcomeSchema.parse(result.continuation);
    const sessionId = ContinuationIdSchema.parse(result.sessionId);
    if (sourceContinuationId === null) {
        if (continuation.kind !== 'fresh' || continuation.continuationId !== sessionId) {
            throw new Error('Managed conversation fresh continuation outcome mismatch.');
        }
        return sessionId;
    }
    if (
        continuation.kind !== 'branched'
        || continuation.sourceContinuationId !== sourceContinuationId
        || continuation.continuationId !== sessionId
    ) {
        throw new Error('Managed conversation branched continuation outcome mismatch.');
    }
    return sessionId;
}

async function revokeReturnedContinuation(
    result: AgentConversationRunResult,
    lease: AgentConversationLease,
    continuations: LlmContinuationStore,
): Promise<void> {
    const sessionId = ContinuationIdSchema.safeParse(result.sessionId);
    const outcome = ContinuationOutcomeSchema.safeParse(result.continuation);
    if (!sessionId.success || !outcome.success) return;
    const exactReturnedChild = lease.headContinuationId === null
        ? outcome.data.kind === 'fresh'
            && outcome.data.continuationId === sessionId.data
        : outcome.data.kind === 'branched'
            && outcome.data.sourceContinuationId === lease.headContinuationId
            && outcome.data.continuationId === sessionId.data;
    if (!exactReturnedChild) return;
    await continuations.revoke(sessionId.data).catch(() => undefined);
}

export function agentConversationTeamKey(teamId: string | null | undefined): string {
    return normalizeTeamKey(teamId);
}

export function workflowMasterConversationKey(
    principalUserId: string,
    teamId: string | null | undefined,
): AgentConversationSessionKey {
    return {
        callerAgent: ASSISTANT_AGENT_NAME,
        principalUserId,
        teamId,
        targetAgent: WORKFLOW_MASTER_AGENT_NAME,
    };
}

export function workflowMasterConversationScopeId(bindingId: string): string {
    return `agent-conversation:${BindingIdSchema.parse(bindingId)}`;
}

function normalizeTeamKey(teamId: string | null | undefined): string {
    const normalizedTeamId = TeamIdSchema.parse(teamId);
    return normalizedTeamId === null || normalizedTeamId === undefined
        ? NO_TEAM_KEY
        : `team:${normalizedTeamId}`;
}

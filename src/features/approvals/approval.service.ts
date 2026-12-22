import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Optional} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {EventEmitter2} from '@nestjs/event-emitter';
import type {ApprovalLevel} from '@sprout/sdk';
import {
    DataSource,
    IsNull,
    LessThanOrEqual,
    type EntityManager,
    type Repository,
} from 'typeorm';
import {UserEntity} from '../identity/users/user.entity';
import {UserIdentityEntity} from '../identity/users/entities/user-identity.entity';
import {ResumeEventEntity, type ResumeEventType} from '../workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../workflows/entities/wait-request.entity';
import {WorkflowActionSetEntity} from '../workflows/entities/workflow-engine-state.entities';
import {WorkflowRunEntity} from '../workflows/entities/workflow-run.entity';
import {ApprovalDeliveryOutboxEntity} from '../workflows/entities/workflow-recovery-state.entities';
import {redactWorkflowSensitive} from '../workflows/runtime/workflow-redaction';
import {
    ApprovalActorSchema,
    ApprovalApproverConstraintsSchema,
    ApprovalRequesterConstraintsSchema,
    ApprovalSubjectSchema,
    type ApprovalActor,
    type ApprovalApproverConstraints,
    type ApprovalOriginKind,
    type ApprovalRequesterConstraints,
    type ApprovalSubject,
    type ResolvedApprovalActor,
    type ResolvedApprovalApproverConstraints,
    type ResolvedApprovalRequesterConstraints,
    type ResolvedApprovalSubject,
} from './approval-contracts';
import {approvalPolicyDigest, requiresApprovalForAction, type ApprovalPolicyConfig} from './approval-policy';
import {AgentMetricsService} from '../../platform/metrics/agent-metrics.service';
import {
    WorkflowActionApprovalDeliveryPayloadSchema,
} from '../channels/core/workflow-question-delivery';

const DEFAULT_APPROVAL_TTL_MS = 30 * 60 * 1000;
const MAX_DISPLAY_BYTES = 16 * 1024;
export const WORKFLOW_APPROVAL_CHANGED_EVENT = 'workflow.approval.changed';

export type ApprovalAuthorization =
    | {authorized: true; grantId: string; persistedPolicyGrant: boolean}
    | {authorized: false; waitRequestId: string; reason: string; terminal?: boolean};

export type ApprovalResolution = 'resolved' | 'duplicate' | 'inactive' | 'expired' | 'forbidden';

export class ApprovalAuthorizationFenceError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ApprovalAuthorizationFenceError';
    }
}

export type ApprovalRequestView = {
    id: string;
    status: WaitRequestEntity['status'];
    originKind: WaitRequestEntity['originKind'];
    workflowRunId: string | null;
    rootWorkflowRunId: string | null;
    approvalLevel: ApprovalLevel | null;
    workflowName: string | null;
    workflowSource: string | null;
    display: unknown;
    requester: ResolvedApprovalRequesterConstraints | null;
    approverConstraints: ResolvedApprovalApproverConstraints | null;
    deliveryReference: unknown;
    expiresAt: Date | null;
};

@Injectable()
export class ApprovalService {
    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly metrics: AgentMetricsService,
        @Optional() private readonly events?: EventEmitter2,
    ) {}

    async authorize(input: {
        originKind: ApprovalOriginKind;
        level: ApprovalLevel;
        subject: ApprovalSubject;
        policy: ApprovalPolicyConfig;
        requester?: ApprovalRequesterConstraints;
        approverConstraints?: ApprovalApproverConstraints;
        display?: unknown;
        deliveryReference?: unknown;
        expiresAt?: Date;
        workflowSource?: string | null;
    }): Promise<ApprovalAuthorization> {
        const subject = ApprovalSubjectSchema.parse(input.subject);
        const display = subject.kind === 'workflow_action_set'
            ? WorkflowActionApprovalDeliveryPayloadSchema.parse(input.display)
            : input.display;
        const requester = input.requester === undefined ? null : ApprovalRequesterConstraintsSchema.parse(input.requester);
        const approverConstraints = input.approverConstraints === undefined
            ? null
            : ApprovalApproverConstraintsSchema.parse(input.approverConstraints);
        const subjectDigest = approvalSubjectDigest(subject, input.level);
        const policyDigest = approvalPolicyDigest(input.policy, subject.policyDigest);
        const policyDecision = requiresApprovalForAction(input.policy, input.level);
        const now = new Date();
        const expiresAt = input.expiresAt ?? new Date(now.getTime() + DEFAULT_APPROVAL_TTL_MS);
        return retrySqliteBusy(() => this.dataSource.transaction(async (manager) => {
            const repository = manager.getRepository(WaitRequestEntity);
            await assertDynamicWorkflowLaunchAuthorizationFence(manager, subject);
            const expiredGrant = await repository.findOne({
                where: {
                    subjectKey: subject.key,
                    subjectDigest,
                    status: 'resumed',
                    consumedAt: IsNull(),
                    expiresAt: LessThanOrEqual(now),
                },
            });
            if (expiredGrant) {
                const expired = await repository.update(
                    {id: expiredGrant.id, status: 'resumed', consumedAt: IsNull()},
                    {status: 'expired'},
                );
                if (expired.affected === 1) {
                    await appendEvent(
                        manager.getRepository(ResumeEventEntity),
                        expiredGrant.id,
                        'wait_request.expired',
                        'expire',
                        {source: 'grant_expiry'},
                        null,
                        `grant-expiry:${expiredGrant.id}`,
                    );
                    if (expiredGrant.rootWorkflowRunId) {
                        await manager.getRepository(WorkflowRunEntity).update(
                            {id: expiredGrant.rootWorkflowRunId, status: 'waiting'},
                            {resumeRequestedAt: now},
                        );
                    }
                    this.recordRequestStatus(expiredGrant, 'expired');
                    this.recordConsumption(expiredGrant, 'expired');
                    this.metrics.recordWorkflowOperational('approval.wait.duration', expiredGrant.workflowName, {
                        origin: expiredGrant.originKind,
                        outcome: 'expired',
                    }, Math.max(0, (now.getTime() - expiredGrant.createdAt.getTime()) / 1000), {
                        workflowSource: expiredGrant.workflowSource,
                    });
                }
            }
            const existing = await repository.findOne({where: {subjectKey: subject.key, subjectDigest, status: 'active'}});
            if (existing) return {authorized: false, waitRequestId: existing.id, reason: policyDecision.reason};
            const terminal = await repository.findOne({where: {subjectKey: subject.key, subjectDigest}, order: {updatedAt: 'DESC'}});
            if (terminal?.status === 'resumed'
                && terminal.consumedAt === null
                && (!terminal.expiresAt || terminal.expiresAt > now)) {
                return {authorized: true, grantId: terminal.id, persistedPolicyGrant: false};
            }
            if (terminal && terminal.status !== 'active') {
                return {authorized: false, waitRequestId: terminal.id, reason: `approval_${terminal.status}`, terminal: true};
            }
            const grantId = randomUUID();
            const approvedByPolicy = !policyDecision.requiresApproval;
            const wait = repository.create({
                id: grantId,
                workflowRunId: subject.workflowRunId,
                workflowName: subject.workflowName,
                workflowSource: input.workflowSource ?? null,
                stepId: subject.stepId,
                originKind: input.originKind,
                subjectKind: subject.kind,
                subjectKey: subject.key,
                subjectDigest,
                executableDigest: subject.executableDigest ?? null,
                inputDigest: subject.inputDigest ?? null,
                capabilityDigest: subject.capabilityDigest,
                rootWorkflowRunId: subject.rootWorkflowRunId,
                executionEpoch: subject.executionEpoch ?? null,
                stepPathJson: encodeBounded(subject.stepPath),
                agentRunId: subject.agentRunId,
                definitionRevision: subject.definitionRevision,
                type: 'approval',
                status: approvedByPolicy ? 'resumed' : 'active',
                promptJson: encodeBounded(display ?? {actionName: subject.actionName}),
                resumeContractJson: encodeBounded({allowedActions: ['approve', 'reject'], actor: {roles: []}, payload: {kind: 'approval', requireCommentOnReject: false}, redactionPaths: []}),
                approvalLevel: input.level,
                policyDigest,
                requesterConstraintsJson: encodeOptional(requester),
                approverConstraintsJson: encodeOptional(approverConstraints),
                deliveryReferenceJson: encodeOptional(input.deliveryReference),
                expiresAt,
                consumedAt: null,
                consumedByIdempotencyKey: null,
            });
            try {
                await repository.save(wait);
            } catch (error) {
                const raced = await repository.findOne({where: {subjectKey: subject.key, subjectDigest, status: 'active'}});
                if (raced) return {authorized: false, waitRequestId: raced.id, reason: policyDecision.reason};
                if (approvedByPolicy) {
                    const racedGrant = await repository.findOne({
                        where: {
                            subjectKey: subject.key,
                            subjectDigest,
                            status: 'resumed',
                            consumedAt: IsNull(),
                        },
                    });
                    if (racedGrant && (!racedGrant.expiresAt || racedGrant.expiresAt > now)) {
                        return {authorized: true, grantId: racedGrant.id, persistedPolicyGrant: false};
                    }
                }
                throw error;
            }
            if (!approvedByPolicy && input.deliveryReference !== undefined) {
                await manager.getRepository(ApprovalDeliveryOutboxEntity).save({waitRequestId: wait.id, destinationJson: encodeBounded(input.deliveryReference), payloadJson: wait.promptJson, attempts: 0, deliveredAt: null, lastError: null});
            }
            await appendEvent(manager.getRepository(ResumeEventEntity), wait.id, approvedByPolicy ? 'wait_request.resumed' : 'wait_request.created', approvedByPolicy ? 'approve' : null, approvedByPolicy ? {source: 'policy'} : null);
            this.metrics.recordWorkflowOperational(
                'approval.request',
                subject.workflowName,
                {origin: input.originKind, status: approvedByPolicy ? 'approved_policy' : 'active', level: input.level},
                1,
                {workflowSource: input.workflowSource},
            );
            return approvedByPolicy
                ? {authorized: true, grantId: wait.id, persistedPolicyGrant: true}
                : {authorized: false, waitRequestId: wait.id, reason: policyDecision.reason};
        }));
    }

    async resolve(
        waitRequestId: string,
        decision: 'approve' | 'reject' | 'comment' | 'cancel',
        actorInput: ApprovalActor | string | null,
        idempotencyKey: string,
        payload?: unknown,
    ): Promise<ApprovalResolution> {
        const suppliedActor = normalizeActor(actorInput);
        return retrySqliteBusy(() => this.dataSource.transaction(async (manager) => {
            const waits = manager.getRepository(WaitRequestEntity);
            const events = manager.getRepository(ResumeEventEntity);
            const wait = await waits.findOne({where: {id: waitRequestId}});
            if (!wait) return 'inactive';
            const actor = await currentApprovalActor(manager, suppliedActor, wait);
            if (suppliedActor !== null && actor === null) return 'forbidden';
            if (!approvalActorAllowed(wait, actor)) return 'forbidden';
            const duplicate = await events.findOne({where: {waitRequestId, idempotencyKey}});
            if (duplicate) return 'duplicate';
            if (wait.status !== 'active') return 'inactive';
            const now = new Date();
            if (
                wait.subjectKind === 'workflow_action_set'
                || wait.subjectKind === 'dynamic_workflow_launch'
            ) {
                const workflowRunId = wait.workflowRunId ?? wait.rootWorkflowRunId;
                const run = workflowRunId === null
                    ? null
                    : await manager.getRepository(WorkflowRunEntity)
                        .findOne({where: {id: workflowRunId}});
                const actionSetIdentityMatches = wait.subjectKind !== 'workflow_action_set'
                    || await matchesOpenWorkflowActionSet(manager, wait, run);
                if (
                    run === null
                    || !['running', 'waiting'].includes(run.status)
                    || run.cancellationRequestedAt !== null
                    || !actionSetIdentityMatches
                ) {
                    const cancelled = await waits.update(
                        {id: wait.id, status: 'active'},
                        {status: 'cancelled'},
                    );
                    if (cancelled.affected === 1) {
                        await appendEvent(
                            events,
                            wait.id,
                            'wait_request.cancelled',
                            'cancel',
                            {
                                source: wait.subjectKind === 'workflow_action_set'
                                    ? 'workflow_action_terminal_fence'
                                    : 'dynamic_workflow_launch_terminal_fence',
                                workflowRunId,
                            },
                            null,
                            wait.subjectKind === 'workflow_action_set'
                                ? `workflow-action-terminal-fence:${wait.id}`
                                : `dynamic-workflow-launch-terminal-fence:${wait.id}`,
                        );
                    }
                    return 'inactive';
                }
            }
            if (wait.expiresAt && wait.expiresAt <= now) {
                const expiredUpdate = await waits.update({id: wait.id, status: 'active'}, {status: 'expired'});
                if (expiredUpdate.affected !== 1) {
                    const racedDuplicate = await events.findOne({where: {waitRequestId, idempotencyKey}});
                    return racedDuplicate ? 'duplicate' : 'inactive';
                }
                await appendEvent(events, wait.id, 'wait_request.expired', 'expire', null, actor, idempotencyKey);
                if (wait.rootWorkflowRunId) await manager.getRepository(WorkflowRunEntity).update({id: wait.rootWorkflowRunId, status: 'waiting'}, {resumeRequestedAt: now});
                this.recordRequestStatus(wait, 'expired');
                this.metrics.recordWorkflowOperational('approval.wait.duration', wait.workflowName, {origin: wait.originKind, outcome: 'expired'}, Math.max(0, (now.getTime() - wait.createdAt.getTime()) / 1000), {workflowSource: wait.workflowSource});
                return 'expired';
            }
            const status = decision === 'approve' ? 'resumed' : decision === 'cancel' ? 'cancelled' : 'rejected';
            const update = await waits.update({id: wait.id, status: 'active'}, {status});
            if (update.affected !== 1) {
                const racedDuplicate = await events.findOne({where: {waitRequestId, idempotencyKey}});
                return racedDuplicate ? 'duplicate' : 'inactive';
            }
            const eventType: ResumeEventType = decision === 'approve' ? 'wait_request.resumed' : decision === 'cancel' ? 'wait_request.cancelled' : 'wait_request.rejected';
            const action = decision === 'comment' ? 'reject' : decision;
            await appendEvent(events, wait.id, eventType, action, payload, actor, idempotencyKey);
            this.recordRequestStatus(wait, decision === 'approve' ? 'approved' : decision === 'comment' ? 'commented' : 'denied');
            this.metrics.recordWorkflowOperational('approval.wait.duration', wait.workflowName, {origin: wait.originKind, outcome: decision}, Math.max(0, (now.getTime() - wait.createdAt.getTime()) / 1000), {workflowSource: wait.workflowSource});
            if (wait.rootWorkflowRunId) {
                await manager.getRepository(WorkflowRunEntity).update(
                    {id: wait.rootWorkflowRunId, status: 'waiting'},
                    {resumeRequestedAt: now},
                );
            }
            return 'resolved';
        }));
    }

    async consumeGrant(input: {grantId: string; idempotencyKey: string; subject: ApprovalSubject; level: ApprovalLevel}): Promise<'consumed' | 'duplicate' | 'mismatch' | 'unavailable'> {
        const subject = ApprovalSubjectSchema.parse(input.subject);
        return retrySqliteBusy(() => this.dataSource.transaction(async (manager) => {
            const waits = manager.getRepository(WaitRequestEntity);
            const wait = await waits.findOne({where: {id: input.grantId}});
            if (!wait || wait.status !== 'resumed' || wait.expiresAt && wait.expiresAt <= new Date()) {
                this.recordConsumption(wait, 'unavailable');
                return 'unavailable';
            }
            if (wait.consumedAt) {
                const outcome = wait.consumedByIdempotencyKey === input.idempotencyKey ? 'duplicate' : 'unavailable';
                this.recordConsumption(wait, outcome);
                return outcome;
            }
            const digest = approvalSubjectDigest(subject, input.level);
            if (wait.subjectDigest !== digest || wait.approvalLevel !== input.level) {
                this.recordConsumption(wait, 'mismatch');
                return 'mismatch';
            }
            const consumedAt = new Date();
            const result = await waits.update({id: wait.id, consumedAt: IsNull()}, {consumedAt, consumedByIdempotencyKey: input.idempotencyKey});
            if (result.affected !== 1) {
                const current = await waits.findOne({where: {id: wait.id}});
                const outcome = current?.consumedByIdempotencyKey === input.idempotencyKey
                    ? 'duplicate'
                    : 'unavailable';
                this.recordConsumption(current, outcome);
                return outcome;
            }
            await appendEvent(manager.getRepository(ResumeEventEntity), wait.id, 'wait_request.grant_consumed', 'approve', {subjectDigest: digest}, null, input.idempotencyKey);
            this.recordConsumption(wait, 'consumed');
            return 'consumed';
        }));
    }

    async getRequest(waitRequestId: string, actorInput?: ApprovalActor | string | null): Promise<ApprovalRequestView | null | 'forbidden'> {
        const wait = await this.dataSource.getRepository(WaitRequestEntity).findOne({where: {id: waitRequestId}});
        if (!wait) return null;
        const actor = actorInput === undefined ? null : await currentApprovalActor(this.dataSource.manager, normalizeActor(actorInput), wait);
        if (actorInput !== undefined && (actor === null || !approvalActorAllowed(wait, actor))) return 'forbidden';
        const level = wait.approvalLevel === 'normal' || wait.approvalLevel === 'critical' ? wait.approvalLevel : null;
        return {
            id: wait.id,
            status: wait.status,
            originKind: wait.originKind,
            workflowRunId: wait.workflowRunId,
            rootWorkflowRunId: wait.rootWorkflowRunId,
            approvalLevel: level,
            workflowName: wait.workflowName,
            workflowSource: wait.workflowSource,
            display: decode(wait.promptJson),
            requester: decodeWithSchema(wait.requesterConstraintsJson, ApprovalRequesterConstraintsSchema),
            approverConstraints: decodeWithSchema(wait.approverConstraintsJson, ApprovalApproverConstraintsSchema),
            deliveryReference: decode(wait.deliveryReferenceJson),
            expiresAt: wait.expiresAt,
        };
    }

    async expire(now = new Date()): Promise<number> {
        const candidates = await this.dataSource.getRepository(WaitRequestEntity).find({
            where: [
                {status: 'active', expiresAt: LessThanOrEqual(now)},
                {status: 'resumed', consumedAt: IsNull(), expiresAt: LessThanOrEqual(now)},
            ],
        });
        let expired = 0;
        for (const candidate of candidates) {
            const changed = await retrySqliteBusy(() => this.dataSource.transaction(async (manager) => {
                const result = candidate.status === 'active'
                    ? await manager.getRepository(WaitRequestEntity).update({id: candidate.id, status: 'active'}, {status: 'expired'})
                    : await manager.getRepository(WaitRequestEntity).update({id: candidate.id, status: 'resumed', consumedAt: IsNull()}, {status: 'expired'});
                if (result.affected !== 1) return false;
                await appendEvent(
                    manager.getRepository(ResumeEventEntity),
                    candidate.id,
                    'wait_request.expired',
                    'expire',
                    candidate.status === 'resumed' ? {source: 'grant_expiry'} : null,
                    null,
                    `expiry:${candidate.id}`,
                );
                if (candidate.rootWorkflowRunId) await manager.getRepository(WorkflowRunEntity).update({id: candidate.rootWorkflowRunId, status: 'waiting'}, {resumeRequestedAt: now});
                return true;
            }));
            if (changed) expired += 1;
            if (changed) {
                this.recordRequestStatus(candidate, 'expired');
                if (candidate.status === 'resumed') this.recordConsumption(candidate, 'expired');
                this.metrics.recordWorkflowOperational('approval.wait.duration', candidate.workflowName, {origin: candidate.originKind, outcome: 'expired'}, Math.max(0, (now.getTime() - candidate.createdAt.getTime()) / 1000), {workflowSource: candidate.workflowSource});
                const workflowRunId = candidate.rootWorkflowRunId ?? candidate.workflowRunId;
                if (workflowRunId !== null) {
                    this.events?.emit(WORKFLOW_APPROVAL_CHANGED_EVENT, {workflowRunId});
                }
            }
        }
        return expired;
    }

    private recordConsumption(wait: WaitRequestEntity | null, outcome: string): void {
        this.metrics.recordWorkflowOperational('approval.grant.consumption', wait?.workflowName ?? null, {origin: wait?.originKind ?? 'mcp', outcome}, 1, {workflowSource: wait?.workflowSource});
    }

    private recordRequestStatus(wait: WaitRequestEntity, status: 'approved' | 'denied' | 'commented' | 'expired'): void {
        const level = wait.approvalLevel === 'normal' || wait.approvalLevel === 'critical' ? wait.approvalLevel : 'none';
        this.metrics.recordWorkflowOperational('approval.request', wait.workflowName, {origin: wait.originKind, status, level}, 1, {workflowSource: wait.workflowSource});
    }
}

async function assertDynamicWorkflowLaunchAuthorizationFence(
    manager: EntityManager,
    subject: ResolvedApprovalSubject,
): Promise<void> {
    if (
        subject.kind !== 'dynamic_workflow_launch'
        && subject.kind !== 'catalog_workflow_launch'
    ) return;
    const workflowRunId = subject.rootWorkflowRunId;
    if (
        workflowRunId === null
        || subject.workflowRunId !== workflowRunId
    ) {
        throw new ApprovalAuthorizationFenceError(
            'Dynamic workflow launch approval does not bind one exact root workflow run.',
        );
    }
    const workflowSource = subject.kind === 'dynamic_workflow_launch'
        ? 'dynamic'
        : 'catalog';
    const query = manager.getRepository(WorkflowRunEntity)
        .createQueryBuilder().update()
        .set({updatedAt: () => '"updatedAt"'})
        .where('id = :workflowRunId', {workflowRunId})
        .andWhere('workflowSource = :workflowSource', {workflowSource})
        .andWhere('workflowName = :workflowName', {workflowName: subject.workflowName})
        .andWhere('launchExecutableDigest = :executableDigest', {
            executableDigest: subject.executableDigest,
        })
        .andWhere('launchInputDigest = :inputDigest', {inputDigest: subject.inputDigest})
        .andWhere('launchCapabilityDigest = :capabilityDigest', {
            capabilityDigest: subject.capabilityDigest,
        })
        .andWhere('launchPolicyDigest = :policyDigest', {
            policyDigest: subject.policyDigest,
        })
        .andWhere('status IN (:...statuses)', {statuses: ['running', 'waiting']})
        .andWhere('cancellationRequestedAt IS NULL');
    const fenced = await query.execute();
    if (fenced.affected !== 1) {
        throw new ApprovalAuthorizationFenceError(
            'Dynamic workflow launch approval is outside its active exact root workflow run.',
        );
    }
}

async function matchesOpenWorkflowActionSet(
    manager: EntityManager,
    wait: WaitRequestEntity,
    run: WorkflowRunEntity | null,
): Promise<boolean> {
    if (
        run === null
        || wait.workflowRunId === null
        || wait.rootWorkflowRunId !== wait.workflowRunId
        || wait.workflowRunId !== run.id
        || wait.stepId === null
        || wait.executableDigest === null
        || wait.inputDigest !== wait.executableDigest
        || wait.policyDigest === null
        || wait.subjectKey
            !== `workflow-action-set:${wait.executableDigest}:${wait.policyDigest}`
        || wait.executionEpoch === null
        || wait.approvalLevel !== 'normal' && wait.approvalLevel !== 'critical'
    ) return false;
    const actionSet = await manager.getRepository(WorkflowActionSetEntity).findOne({
        where: {
            workflowRunId: wait.workflowRunId,
            stepId: wait.stepId,
            actionDigest: wait.executableDigest,
        },
    });
    if (
        actionSet === null
        || actionSet.approvalLevel !== wait.approvalLevel
        || actionSet.executionEpoch < wait.executionEpoch
        || actionSet.executionEpoch > run.executionEpoch
        || actionSet.status !== 'prepared' && actionSet.status !== 'waiting'
    ) return false;
    return true;
}

export function approvalSubjectDigest(subjectInput: ApprovalSubject, level: ApprovalLevel): string {
    const subject = ApprovalSubjectSchema.parse(subjectInput);
    return createHash('sha256').update(stableJson({
        kind: subject.kind,
        key: subject.key,
        actionName: subject.actionName,
        args: subject.args,
        capabilityDigest: subject.capabilityDigest,
        policyDigest: subject.policyDigest,
        rootWorkflowRunId: subject.rootWorkflowRunId,
        workflowName: subject.workflowName,
        definitionRevision: subject.definitionRevision,
        stepId: subject.stepId,
        stepPath: subject.stepPath,
        executableDigest: subject.executableDigest ?? null,
        inputDigest: subject.inputDigest ?? null,
        level,
    })).digest('hex');
}

async function appendEvent(repository: Repository<ResumeEventEntity>, waitRequestId: string, type: ResumeEventType, action: 'approve' | 'reject' | 'cancel' | 'expire' | null, payload: unknown, actor: ResolvedApprovalActor | null = null, idempotencyKey: string | null = null): Promise<void> {
    const sequence = await repository.count({where: {waitRequestId}}) + 1;
    await repository.save(repository.create({id: randomUUID(), waitRequestId, sequence, type, actorUserId: actor?.userId ?? null, actorJson: encodeOptional(actor), action, idempotencyKey, payloadJson: encodeOptional(payload)}));
}

function encodeOptional(value: unknown): string | null {
    return value === undefined || value === null ? null : encodeBounded(value);
}

function encodeBounded(value: unknown): string {
    const encoded = JSON.stringify(redactWorkflowSensitive(value));
    if (Buffer.byteLength(encoded) <= MAX_DISPLAY_BYTES) return encoded;
    return JSON.stringify({truncated: true, originalBytes: Buffer.byteLength(encoded)});
}

function stableJson(value: unknown): string {
    if (value === undefined) return 'null';
    if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? 'null' : stableJson(entry)).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        return `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function normalizeActor(input: ApprovalActor | string | null): ResolvedApprovalActor | null {
    if (input === null) return null;
    if (typeof input === 'string') return ApprovalActorSchema.parse({userId: input, externalUserId: input, roles: []});
    return ApprovalActorSchema.parse(input);
}

async function currentApprovalActor(
    manager: EntityManager,
    actor: ResolvedApprovalActor | null,
    wait: WaitRequestEntity,
): Promise<ResolvedApprovalActor | null> {
    if (actor === null) return null;
    const identity = actor.channel !== undefined && actor.externalUserId !== undefined
        ? await manager.getRepository(UserIdentityEntity).findOneBy({
            channel: actor.channel, externalId: actor.externalUserId,
        })
        : null;
    const userId = actor.channel !== undefined ? identity?.userId : actor.userId;
    if (userId === undefined) return null;
    const user = await manager.getRepository(UserEntity).findOneBy({userId});
    if (user === null || !user.active) return null;
    const workflowRunId = wait.workflowRunId ?? wait.rootWorkflowRunId;
    if (workflowRunId !== null) {
        const run = await manager.getRepository(WorkflowRunEntity).findOneBy({id: workflowRunId});
        if (run === null || (run.scope === 'team' && user.role !== 'admin' && user.teamId !== (run.attributionTeamId ?? run.direction))) return null;
    }
    return {...actor, userId: user.userId, teamId: user.teamId, roles: [user.role]};
}

function approvalActorAllowed(wait: WaitRequestEntity, actor: ResolvedApprovalActor | null): boolean {
    const constraints = decodeWithSchema(wait.approverConstraintsJson, ApprovalApproverConstraintsSchema);
    const requester = decodeWithSchema(wait.requesterConstraintsJson, ApprovalRequesterConstraintsSchema);
    if (!constraints) return actor !== null || requester === null;
    if (!actor) return false;
    if (constraints.requireRequesterMatch && requester && !sameActor(actor, requester)) return false;
    if (constraints.userIds.length > 0 && (!actor.userId || !constraints.userIds.includes(actor.userId))) return false;
    if (constraints.externalUserIds.length > 0 && (!actor.externalUserId || !constraints.externalUserIds.includes(actor.externalUserId))) return false;
    if (constraints.channels.length > 0 && (!actor.channel || !constraints.channels.includes(actor.channel))) return false;
    if (constraints.teamIds.length > 0 && (!actor.teamId || !constraints.teamIds.includes(actor.teamId))) return false;
    if (constraints.roles.length > 0 && !constraints.roles.some((role) => actor.roles.includes(role))) return false;
    return true;
}

function sameActor(actor: ResolvedApprovalActor, requester: ResolvedApprovalRequesterConstraints): boolean {
    if (requester.userId) return actor.userId === requester.userId;
    if (requester.externalUserId) return actor.externalUserId === requester.externalUserId
        && (requester.channel === undefined || actor.channel === requester.channel);
    return false;
}

async function retrySqliteBusy<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            if (!isSqliteBusy(error) || attempt >= 4) throw error;
            await new Promise<void>((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        }
    }
}

function isSqliteBusy(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = 'code' in error ? error.code : null;
    return code === 'SQLITE_BUSY'
        || error instanceof Error && error.message.includes('SQLITE_BUSY');
}

function decode(value: string | null): unknown {
    if (!value) return null;
    try { return JSON.parse(value) as unknown; } catch { return null; }
}

function decodeWithSchema<T>(value: string | null, schema: {safeParse(input: unknown): {success: true; data: T} | {success: false}}): T | null {
    const parsed = schema.safeParse(decode(value));
    return parsed.success ? parsed.data : null;
}

import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {DataSource} from 'typeorm';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import type {ApprovalSubject} from '../../../src/features/approvals/approval-contracts';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {createApprovalTestMetrics} from './approval-test-metrics';

let dataSource: DataSource | null = null;

afterEach(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
    dataSource = null;
});

void test('single-action approval resolves once and consumes only the exact subject', async () => {
    const service = await createService();
    const subject = standaloneSubject('manual-exact');
    const authorization = await service.authorize({
        originKind: 'mcp',
        level: 'critical',
        subject,
        policy: {
            mode: 'approvals_for_all',
            allowedModes: ['approvals_for_all'],
        },
    });
    assert.equal(authorization.authorized, false);
    if (authorization.authorized) return;

    assert.equal(
        await service.resolve(
            authorization.waitRequestId,
            'approve',
            'approver',
            'callback-1',
        ),
        'resolved',
    );
    assert.equal(
        await service.resolve(
            authorization.waitRequestId,
            'approve',
            'approver',
            'callback-1',
        ),
        'duplicate',
    );
    assert.equal(await service.consumeGrant({
        grantId: authorization.waitRequestId,
        idempotencyKey: 'dispatch-1',
        subject: {...subject, agentRunId: 'new-attempt'},
        level: 'critical',
    }), 'consumed');
    assert.equal(await service.consumeGrant({
        grantId: authorization.waitRequestId,
        idempotencyKey: 'dispatch-1',
        subject,
        level: 'critical',
    }), 'duplicate');
    assert.equal(await service.consumeGrant({
        grantId: authorization.waitRequestId,
        idempotencyKey: 'dispatch-2',
        subject: {...subject, args: {issueKey: 'SP-2'}},
        level: 'critical',
    }), 'unavailable');

    const events = await requireDataSource().getRepository(ResumeEventEntity)
        .findBy({waitRequestId: authorization.waitRequestId});
    assert.equal(
        events.filter((event) => event.type === 'wait_request.grant_consumed').length,
        1,
    );
});

void test('policy-approved exact grants survive restart until their one-shot consumption', async () => {
    const service = await createService();
    const subject = standaloneSubject('policy-exact');
    const authorization = await service.authorize({
        originKind: 'delegate',
        level: 'normal',
        subject,
        policy: {mode: 'full_auto', allowedModes: ['full_auto']},
    });
    assert.equal(authorization.authorized, true);
    if (!authorization.authorized) return;
    assert.equal(authorization.persistedPolicyGrant, true);

    const restarted = new ApprovalService(requireDataSource(), createApprovalTestMetrics());
    const repeated = await restarted.authorize({
        originKind: 'delegate',
        level: 'normal',
        subject,
        policy: {mode: 'full_auto', allowedModes: ['full_auto']},
    });
    assert.deepEqual(repeated, {
        authorized: true,
        grantId: authorization.grantId,
        persistedPolicyGrant: false,
    });
    assert.equal(await restarted.consumeGrant({
        grantId: authorization.grantId,
        idempotencyKey: 'policy-dispatch',
        subject,
        level: 'normal',
    }), 'consumed');

    const changed = await restarted.authorize({
        originKind: 'delegate',
        level: 'normal',
        subject: {...subject, args: {issueKey: 'SP-2'}},
        policy: {mode: 'full_auto', allowedModes: ['full_auto']},
    });
    assert.equal(changed.authorized, true);
    if (!changed.authorized) return;
    assert.notEqual(changed.grantId, authorization.grantId);
});

void test('consumed grants cannot authorize the same exact action again', async () => {
    const service = await createService();
    const subject = standaloneSubject('one-shot-exact');
    const authorization = await service.authorize({
        originKind: 'mcp',
        level: 'critical',
        subject,
        policy: {mode: 'full_auto', allowedModes: ['full_auto']},
    });
    assert.equal(authorization.authorized, true);
    if (!authorization.authorized) return;
    assert.equal(await service.consumeGrant({
        grantId: authorization.grantId,
        idempotencyKey: 'one-shot-consumption',
        subject,
        level: 'critical',
    }), 'consumed');
    assert.deepEqual(await service.authorize({
        originKind: 'mcp',
        level: 'critical',
        subject,
        policy: {mode: 'full_auto', allowedModes: ['full_auto']},
    }), {
        authorized: false,
        waitRequestId: authorization.grantId,
        reason: 'approval_resumed',
        terminal: true,
    });
});

void test('persisted approver constraints are enforced before the terminal CAS', async () => {
    const service = await createService();
    const authorization = await service.authorize({
        originKind: 'mcp',
        level: 'normal',
        subject: standaloneSubject('actor-bound'),
        policy: {
            mode: 'approvals_for_all',
            allowedModes: ['approvals_for_all'],
        },
        requester: {
            userId: 'user-1',
            externalUserId: 'U1',
            channel: 'slack',
        },
        approverConstraints: {
            externalUserIds: ['U1'],
            channels: ['slack'],
            requireRequesterMatch: true,
        },
    });
    assert.equal(authorization.authorized, false);
    if (authorization.authorized) return;

    assert.equal(await service.resolve(
        authorization.waitRequestId,
        'approve',
        {externalUserId: 'U2', channel: 'slack'},
        'wrong-actor',
    ), 'forbidden');
    assert.equal(await service.resolve(
        authorization.waitRequestId,
        'approve',
        {externalUserId: 'U1', channel: 'telegram'},
        'wrong-channel',
    ), 'forbidden');
    assert.equal(await service.resolve(
        authorization.waitRequestId,
        'approve',
        {externalUserId: 'U1', channel: 'slack'},
        'right-actor',
    ), 'resolved');
});

void test('approval reads and resolution recheck active canonical membership and ignore forged roles', async () => {
    const service = await createService();
    const authorization = await service.authorize({
        originKind: 'mcp', level: 'normal', subject: standaloneSubject('current-membership'),
        policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']},
        requester: {userId: 'user-1', externalUserId: 'U1', channel: 'slack'},
        approverConstraints: {userIds: ['user-1'], teamIds: ['team-a'], roles: ['owner'], requireRequesterMatch: true},
    });
    assert.equal(authorization.authorized, false);
    if (authorization.authorized) return;
    const actor = {userId: 'U1', externalUserId: 'U1', channel: 'slack' as const, teamId: 'team-a', roles: ['owner']};
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', actor, 'forged-role'), 'forbidden');
    await requireDataSource().getRepository(UserEntity).update({userId: 'user-1'}, {role: 'owner', active: false});
    assert.equal(await service.getRequest(authorization.waitRequestId, actor), 'forbidden');
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', actor, 'revoked'), 'forbidden');
    await requireDataSource().getRepository(TeamEntity).insert({teamId: 'team-b', name: 'Team B'});
    await requireDataSource().getRepository(UserEntity).update({userId: 'user-1'}, {active: true, teamId: 'team-b'});
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', actor, 'old-team'), 'forbidden');
    assert.equal((await requireDataSource().getRepository(WaitRequestEntity).findOneByOrFail({id: authorization.waitRequestId})).status, 'active');
    await requireDataSource().getRepository(UserEntity).update({userId: 'user-1'}, {teamId: 'team-a'});
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', {...actor, roles: []}, 'actual-owner'), 'resolved');
    const event = await requireDataSource().getRepository(ResumeEventEntity).findOneByOrFail({waitRequestId: authorization.waitRequestId, idempotencyKey: 'actual-owner'});
    assert.equal(event.actorUserId, 'user-1');
});

void test('equal external IDs on different channels cannot substitute the canonical requester', async () => {
    const service = await createService();
    await requireDataSource().getRepository(UserIdentityEntity).insert({channel: 'telegram', externalId: 'U1', userId: 'approver'});
    const authorization = await service.authorize({originKind: 'mcp', level: 'normal', subject: standaloneSubject('channel-identity'), policy: {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']}, requester: {userId: 'user-1', externalUserId: 'U1', channel: 'slack'}, approverConstraints: {requireRequesterMatch: true}});
    assert.equal(authorization.authorized, false);
    if (authorization.authorized) return;
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', {userId: 'user-1', externalUserId: 'U1', channel: 'telegram'}, 'wrong-canonical-user'), 'forbidden');
    assert.equal(await service.resolve(authorization.waitRequestId, 'approve', {externalUserId: 'U1', channel: 'slack'}, 'right-canonical-user'), 'resolved');
});

function standaloneSubject(key: string): ApprovalSubject {
    return {
        kind: 'mcp_tool',
        key,
        actionName: 'jira.updateIssue',
        args: {issueKey: 'SP-1'},
        capabilityDigest: 'capability-v1',
        policyDigest: 'policy-v1',
        rootWorkflowRunId: null,
        workflowRunId: null,
        workflowName: null,
        agentRunId: null,
        stepId: null,
        stepPath: [],
    };
}

async function createService(): Promise<ApprovalService> {
    dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [UserEntity, TeamEntity, UserIdentityEntity,
            WaitRequestEntity,
            ResumeEventEntity,
            WorkflowRunEntity,
        ],
    });
    await dataSource.initialize();
    await dataSource.getRepository(TeamEntity).insert({teamId: 'team-a', name: 'Team A'});
    await dataSource.getRepository(UserEntity).insert([{userId: 'approver', teamId: 'team-a'}, {userId: 'user-1', teamId: 'team-a'}]);
    await dataSource.getRepository(UserIdentityEntity).insert({channel: 'slack', externalId: 'U1', userId: 'user-1'});
    return new ApprovalService(dataSource, createApprovalTestMetrics());
}

function requireDataSource(): DataSource {
    if (dataSource === null) throw new Error('Approval test data source is unavailable.');
    return dataSource;
}

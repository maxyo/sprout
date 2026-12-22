import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    AutomationIntentSchema,
    DecisionSchema,
    EpisodeSchema,
    RunLessonSchema,
} from '../../../packages/core/src/entities/knowledge-entities';
import {MemoryKeySchema} from '../../../packages/core/src/entities/memory-key';
import {
    buildApprovalDecision,
    buildAutomationIntent,
    buildIntegrationEpisode,
    buildRunEpisode,
    buildRunLesson,
} from '../../../src/features/memory/projection/memory-projection.builders';
import {
    clampText,
    failureSignature,
    isoInstant,
    memoryProjectionKey,
    normalizeFailureText,
    projectionTags,
} from '../../../src/features/memory/projection/memory-projection.contracts';
import {
    MemoryRunFailureLedger,
} from '../../../src/features/memory/projection/memory-run-failure-ledger';
import {
    correlationLabel,
    isProjectedProvider,
    readTriggerLaunch,
    triggerDetail,
    triggerSubject,
} from '../../../src/features/memory/projection/memory-trigger-payload';
import {
    automationStatus,
    scheduleCadence,
} from '../../../src/features/memory/projection/memory-schedule-projection.listener';

/**
 * The pure half of event-driven projection: keys, signatures, the failure
 * ledger and the candidate builders. Nothing here touches a store, so what each
 * tap actually writes is asserted directly against the contract that has to
 * accept it.
 */

void test('a projection key is always a legal memory key, whatever the subject looks like', () => {
    const subjects: readonly string[][] = [
        ['workflow-run', 'Nightly Report', '550e8400-e29b-41d4-a716-446655440000'],
        ['issue-event', 'CPU у сервиса «api» > 90%', 'jira.issue:1:abc'],
        ['schedule', '   ', ''],
        ['integration-event', 'jira', 'SPR-123', 'jira.issue.updated:xyz'],
        ['workflow-failure', 'x'.repeat(400), 'y'.repeat(400)],
        ['approval-note', '!!!', '???'],
    ];
    for (const [prefix, ...parts] of subjects) {
        const key = memoryProjectionKey(prefix ?? '', ...parts);
        assert.equal(MemoryKeySchema.safeParse(key).success, true, `rejected key: ${key}`);
        assert.ok(key.length <= 128);
    }
});

void test('a projection key converges for the same subject and separates subjects a slug would merge', () => {
    const first = memoryProjectionKey('issue-event', 'CPU high', 'corr-1');
    assert.equal(first, memoryProjectionKey('issue-event', 'CPU high', 'corr-1'));
    // Both slug to "cpu-high": only the digest keeps them apart, which is the
    // whole reason it is there.
    assert.notEqual(first, memoryProjectionKey('issue-event', 'CPU  high', 'corr-1'));
    assert.notEqual(first, memoryProjectionKey('issue-event', 'CPU high', 'corr-2'));
});

void test('a failure signature ignores the parts of a message that change every run', () => {
    const first = failureSignature(
        'deploy',
        'Step "publish" failed after 3 attempts at 2026-08-28T10:00:00Z '
        + '(run 550e8400-e29b-41d4-a716-446655440000)',
    );
    const second = failureSignature(
        'deploy',
        'Step "publish" failed after 5 attempts at 2026-08-29T11:30:00Z '
        + '(run 660e8400-e29b-41d4-a716-446655440111)',
    );
    assert.equal(first, second);
    assert.notEqual(first, failureSignature('deploy', 'Step "publish" hit a quota limit'));
    assert.notEqual(first, failureSignature('other-workflow', 'Step "publish" failed'));
    assert.match(normalizeFailureText('Timeout after 30s'), /<n>/u);
});

void test('the failure ledger counts repeats, ignores redeliveries and stays bounded', () => {
    const ledger = new MemoryRunFailureLedger(3, 2);
    assert.deepEqual(ledger.observe('sig', 'run-1'), {occurrences: 1, runIds: ['run-1']});
    // The same terminal event delivered twice is one failure, not two.
    assert.deepEqual(ledger.observe('sig', 'run-1'), {occurrences: 1, runIds: ['run-1']});
    assert.deepEqual(ledger.observe('sig', 'run-2'), {occurrences: 2, runIds: ['run-1', 'run-2']});
    assert.deepEqual(ledger.observe('sig', 'run-3'), {occurrences: 3, runIds: ['run-2', 'run-3']});

    for (const signature of ['a', 'b', 'c', 'd']) ledger.observe(signature, 'run');
    assert.equal(ledger.size, 3);
});

void test('clampText and projectionTags never exceed a contract maximum', () => {
    assert.equal(clampText('a'.repeat(50), 10).length, 10);
    assert.equal(clampText('  spaced   out  ', 100), 'spaced out');
    const tags = projectionTags('one', 'one', null, undefined, 'x'.repeat(200));
    assert.deepEqual(tags.slice(0, 1), ['one']);
    assert.equal(tags.length, 2);
    assert.equal(tags[1]?.length, 64);
});

void test('isoInstant falls back rather than writing an unparseable timestamp', () => {
    assert.equal(isoInstant('2026-08-28T10:00:00.000Z', 'x'), '2026-08-28T10:00:00.000Z');
    assert.equal(isoInstant('not a date', '2026-01-01T00:00:00.000Z'), '2026-01-01T00:00:00.000Z');
    assert.equal(isoInstant(null, '2026-01-01T00:00:00.000Z'), '2026-01-01T00:00:00.000Z');
});

void test('a run episode is an account of the run and never a copy of it', () => {
    const candidate = buildRunEpisode({
        workflowName: 'nightly-report',
        workflowRunId: 'run-1',
        status: 'failed',
        failed: true,
        error: 'Connection refused',
        scope: 'team',
        launchedBy: 'u-1',
        occurredAt: '2026-08-28T10:00:10.000Z',
        startedAt: '2026-08-28T10:00:00.000Z',
        triggerAncestry: ['trigger-a'],
    });
    const parsed = EpisodeSchema.parse(candidate.data);
    assert.equal(candidate.entity, 'Episode');
    assert.equal(parsed.runId, 'run-1');
    assert.equal(parsed.occurredAt, '2026-08-28T10:00:10.000Z');
    assert.match(parsed.summary, /failed/u);
    assert.match(parsed.summary, /Connection refused/u);
    assert.match(parsed.summary, /about 10 seconds/u);
    assert.match(parsed.summary, /trigger-a/u);
    // The pointer is there; the payload the run produced is not.
    assert.equal(Object.keys(candidate.data).includes('output'), false);
});

void test('a run lesson is keyed by the failure and carries run ids as structured evidence', () => {
    const candidate = buildRunLesson({
        workflowName: 'nightly-report',
        occurrences: 4,
        runIds: ['run-1', 'run-2'],
        error: 'Connection refused',
        observedAt: '2026-08-28T10:00:10.000Z',
        signature: 'abc123',
    });
    const parsed = RunLessonSchema.parse(candidate.data);
    assert.equal(candidate.entity, 'RunLesson');
    assert.deepEqual(parsed.runIds, ['run-1', 'run-2']);
    assert.match(parsed.lesson, /failed the same way 4 times/u);
    assert.deepEqual(candidate.relations, []);
    assert.deepEqual(candidate.externalEvidence, [{
        kind: 'workflow_run',
        locator: 'workflow-run:run-1',
        externalId: 'run-1',
        label: 'nightly-report',
    }, {
        kind: 'workflow_run',
        locator: 'workflow-run:run-2',
        externalId: 'run-2',
        label: 'nightly-report',
    }]);
    // The same failure always produces the same key, whatever the count.
    assert.equal(
        parsed.key,
        RunLessonSchema.parse(buildRunLesson({
            workflowName: 'nightly-report',
            occurrences: 99,
            runIds: [],
            error: 'Connection refused',
            observedAt: '2027-01-01T00:00:00.000Z',
            signature: 'abc123',
        }).data).key,
    );
});

void test('an approval note says in its own text that it is not authorization', () => {
    const candidate = buildApprovalDecision({
        waitRequestId: 'wait-1',
        workflowName: 'deploy',
        subject: 'the tool "scm_merge"',
        decision: 'rejected',
        comment: 'Only merge after the release branch is cut.',
        actor: 'maxim',
        resolvedAt: '2026-08-28T10:00:00.000Z',
        approvalLevel: 'critical',
    });
    const parsed = DecisionSchema.parse(candidate.data);
    assert.equal(candidate.entity, 'Decision');
    assert.match(parsed.statement, /Only merge after the release branch is cut\./u);
    assert.match(parsed.statement, /not authorization for any future action/u);
    assert.equal(parsed.decidedBy, 'maxim');
    assert.equal(parsed.decidedAt, '2026-08-28T10:00:00.000Z');
    assert.match(candidate.attribute ?? '', /^approval-decision-/u);
    assert.deepEqual(candidate.subject, {kind: 'team'});
});

void test('an integration episode carries its subject in the tags and points at no live state', () => {
    const candidate = buildIntegrationEpisode({
        provider: 'jira',
        triggerType: 'jira.issue.transitioned',
        correlationId: 'jira.issue.transitioned:evt-1',
        subject: 'SPR-123',
        detail: 'moved to In Review',
        occurredAt: '2026-08-28T10:00:00.000Z',
        workflowName: 'hydrate-task',
        workflowRunId: 'run-1',
    });
    const parsed = EpisodeSchema.parse(candidate.data);
    assert.equal(candidate.entity, 'Episode');
    assert.ok(parsed.tags.includes('SPR-123'));
    assert.match(parsed.summary, /authoritative for the current state of SPR-123/u);
});

void test('an automation intent states the intention and dates the status', () => {
    const candidate = buildAutomationIntent({
        scheduleId: 'sched-1',
        scheduleName: 'Nightly report',
        workflowName: 'nightly-report',
        scheduleKind: 'cron',
        cadence: 'on the cron schedule "0 3 * * *" (Europe/Moscow)',
        status: 'active',
        observedAt: '2026-08-28T03:00:00.000Z',
    });
    const parsed = AutomationIntentSchema.parse(candidate.data);
    assert.equal(candidate.entity, 'AutomationIntent');
    assert.equal(parsed.statusRaw, 'active');
    assert.equal(parsed.observedAt, '2026-08-28T03:00:00.000Z');
    assert.equal(parsed.mechanism, 'schedule');
    assert.match(parsed.intent, /scheduler is authoritative/u);
});

void test('schedule cadence and status map onto the closed automation vocabulary', () => {
    const base = {
        id: 's',
        name: 'n',
        workflowName: 'w',
        cronExpression: '0 3 * * *',
        timezone: 'UTC',
        intervalSeconds: 900,
        status: 'active',
    };
    assert.match(scheduleCadence({...base, scheduleKind: 'cron'}) ?? '', /cron schedule/u);
    assert.equal(scheduleCadence({...base, scheduleKind: 'interval'}), 'every 900 seconds');
    assert.equal(
        scheduleCadence({...base, scheduleKind: 'interval', intervalSeconds: null}),
        null,
    );
    assert.equal(automationStatus('active'), 'active');
    assert.equal(automationStatus('paused'), 'paused');
    assert.equal(automationStatus('disabled'), 'retired');
});

void test('a trigger launch is read strictly from the caller context the dispatcher wrote', () => {
    const launch = readTriggerLaunch({
        trigger: {
            id: 'trigger-1',
            provider: 'jira',
            type: 'jira.issue.updated',
            correlationId: 'jira.issue:1:abc',
            eventId: 'evt-1',
            ancestry: ['trigger-1'],
        },
    });
    assert.deepEqual(launch, {
        id: 'trigger-1',
        provider: 'jira',
        type: 'jira.issue.updated',
        correlationId: 'jira.issue:1:abc',
        eventId: 'evt-1',
    });
    assert.equal(readTriggerLaunch({}), null);
    assert.equal(readTriggerLaunch({trigger: {id: 'x'}}), null);
    assert.equal(isProjectedProvider('grafana'), false);
    assert.equal(isProjectedProvider('jira'), true);
    assert.equal(isProjectedProvider('gitlab'), true);
    assert.equal(isProjectedProvider('telegram'), false);
});

void test('mapped trigger inputs are read by convention, nested one level, and never invented', () => {
    assert.equal(triggerSubject({issueKey: 'SPR-1', title: 'x'}), 'SPR-1');
    assert.equal(triggerSubject({alert: {alertName: 'API latency'}}), 'API latency');
    assert.equal(triggerSubject({unrelated: 'value'}), null);
    assert.equal(triggerDetail({summary: 'p99 above 2s'}), 'p99 above 2s');
    assert.equal(correlationLabel('jira.issue:1:fingerprint-9'), '1:fingerprint-9');
    assert.equal(correlationLabel('plain'), 'plain');
});

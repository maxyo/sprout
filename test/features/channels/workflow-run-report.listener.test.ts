import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    WorkflowRunReportListener,
} from '../../../src/features/channels/core/workflow-run-report.listener';
import {
    workflowRunReportDigest,
    type WorkflowRunReportView,
} from '../../../src/features/channels/core/workflow-run-report';
import type {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {
    WorkflowRunReportViewService,
} from '../../../src/features/channels/core/workflow-run-report-view.service';
import type {
    ClaimedWorkflowRunReport,
    WorkflowRunReportService,
} from '../../../src/features/workflows/engine/state/workflow-run-report.service';
import type {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';

type ReportRow = {
    state: 'active' | 'settled' | 'failed' | 'unsupported';
    transportMode: 'legacy_message' | 'slack_stream';
    messageId: string | null;
    renderDigest: string | null;
    revision: number;
    attempts: number;
    claimToken: string | null;
    lastError: string | null;
};

type Harness = {
    listener: WorkflowRunReportListener;
    row: ReportRow;
    posts: {channelId: string; text: string}[];
    updates: {channelId: string; messageId: string; revision: number}[];
    stops: {channelId: string; messageId: string; revision: number}[];
    setRun: (run: Partial<WorkflowRunEntity>) => void;
    setView: (view: WorkflowRunReportView | null) => void;
    failNextPost: (error: Error) => void;
    failNextStop: (error: Error) => void;
    blockNextPost: () => {entered: Promise<void>; release: () => void};
};

function reportView(overrides: Partial<WorkflowRunReportView> = {}): WorkflowRunReportView {
    return {
        workflowRunId: 'run-1',
        workflowName: 'develop',
        rootStateScope: 'develop',
        workflowDescription: null,
        status: 'running',
        completionSequence: 0,
        revision: 0,
        startedAt: '2026-08-11T10:00:00.000Z',
        finishedAt: null,
        errorSummary: null,
        recovery: null,
        pendingPrompt: null,
        totals: {total: 2, completed: 1, failed: 0, active: 1, pending: 0},
        approvals: [],
        steps: [],
        truncated: false,
        graphUnavailable: false,
        ...overrides,
    };
}

function baseRun(): WorkflowRunEntity {
    return {
        id: 'run-1',
        workflowName: 'develop',
        status: 'running',
        completionSequence: 0,
        createdByUserId: 'U1',
        launchChannel: 'slack',
        launchChannelId: 'C1',
        launchThreadId: '171.1',
        launchExternalUserId: 'U1',
        launchTenantId: 'T1',
        launchIsDirectMessage: false,
        scope: 'personal',
        ownerUserId: 'U1',
        direction: null,
    } as WorkflowRunEntity;
}

function harness(options: {
    minUpdateIntervalMs?: number;
    transportMode?: ReportRow['transportMode'];
} = {}): Harness {
    const row: ReportRow = {
        state: 'active',
        transportMode: options.transportMode ?? 'legacy_message',
        messageId: null,
        renderDigest: null,
        revision: 0,
        attempts: 0,
        claimToken: null,
        lastError: null,
    };
    let run = baseRun();
    let view: WorkflowRunReportView | null = reportView();
    let postError: Error | null = null;
    let stopError: Error | null = null;
    let postBlock: {entered: () => void; wait: Promise<void>} | null = null;
    const posts: {channelId: string; text: string}[] = [];
    const updates: {channelId: string; messageId: string; revision: number}[] = [];
    const stops: {channelId: string; messageId: string; revision: number}[] = [];
    let claimCounter = 0;

    const reports = {
        claim: async (): Promise<ClaimedWorkflowRunReport | null> => {
            if (row.state !== 'active' || row.claimToken !== null) return null;
            claimCounter += 1;
            row.claimToken = `claim-${claimCounter}`;
            return {
                workflowRunId: 'run-1',
                claimToken: row.claimToken,
                transportMode: row.transportMode,
                messageId: row.messageId,
                renderDigest: row.renderDigest,
                revision: row.revision,
                attempts: row.attempts,
                createdAt: new Date('2026-08-11T10:00:00.000Z'),
            };
        },
        release: async (input: {claimToken: string}) => {
            if (row.claimToken !== input.claimToken) return;
            row.claimToken = null;
        },
        recordMessageId: async (input: {claimToken: string; messageId: string}) => {
            if (row.claimToken !== input.claimToken) return false;
            row.messageId = input.messageId;
            return true;
        },
        convertStreamToMessage: async (input: {claimToken: string}) => {
            if (row.claimToken !== input.claimToken || row.transportMode !== 'slack_stream') {
                return false;
            }
            row.transportMode = 'legacy_message';
            return true;
        },
        commitRender: async (input: {
            claimToken: string;
            messageId: string;
            renderDigest: string;
            settle: boolean;
        }) => {
            if (row.claimToken !== input.claimToken) return false;
            row.messageId = input.messageId;
            row.renderDigest = input.renderDigest;
            row.revision += 1;
            row.attempts = 0;
            row.claimToken = null;
            if (input.settle) row.state = 'settled';
            return true;
        },
        settle: async (input: {
            claimToken: string;
            state: ReportRow['state'];
            error?: string | null;
        }) => {
            if (row.claimToken !== input.claimToken) return false;
            row.state = input.state;
            row.lastError = input.error ?? null;
            row.claimToken = null;
            return true;
        },
        retry: async (input: {claimToken: string; error: string}) => {
            if (row.claimToken !== input.claimToken) return false;
            row.attempts += 1;
            row.lastError = input.error;
            row.claimToken = null;
            return true;
        },
        settleUnclaimed: async () => true,
        reopen: async () => true,
        listDrifted: async () => [],
        listStale: async () => [],
        purgeSettled: async () => 0,
    };

    const gateway = {
        renderReport: (rendered: WorkflowRunReportView) => ({
            text: `report r${rendered.revision}`,
            blocks: [{type: 'section', revision: rendered.revision}],
        }),
        postReport: async (ctx: {channelId: string}, msg: {text: string}) => {
            if (postBlock !== null) {
                const block = postBlock;
                postBlock = null;
                block.entered();
                await block.wait;
            }
            if (postError !== null) {
                const error = postError;
                postError = null;
                throw error;
            }
            posts.push({channelId: ctx.channelId, text: msg.text});
            return {messageId: 'ts-1'};
        },
        updateReport: async (channelId: string, messageId: string, msg: {blocks?: unknown[]}) => {
            const block = (msg.blocks?.[0] ?? {}) as {revision?: number};
            updates.push({channelId, messageId, revision: block.revision ?? -1});
        },
        startReportStream: async (ctx: {channelId: string}, rendered: WorkflowRunReportView) => {
            if (postError !== null) {
                const error = postError;
                postError = null;
                throw error;
            }
            posts.push({channelId: ctx.channelId, text: `report r${rendered.revision}`});
            return {messageId: 'ts-1'};
        },
        appendReportStream: async (
            channelId: string,
            messageId: string,
            rendered: WorkflowRunReportView,
        ) => {
            updates.push({channelId, messageId, revision: rendered.revision});
        },
        stopReportStream: async (
            channelId: string,
            messageId: string,
            rendered: WorkflowRunReportView,
        ) => {
            if (stopError !== null) {
                const error = stopError;
                stopError = null;
                throw error;
            }
            stops.push({channelId, messageId, revision: rendered.revision});
        },
    };

    const listener = new WorkflowRunReportListener(
        {findOneBy: async () => Promise.resolve(run)} as never,
        reports as unknown as WorkflowRunReportService,
        {build: async () => Promise.resolve(view)} as unknown as WorkflowRunReportViewService,
        {
            tryGet: () => ({
                kind: 'slack',
                client: {},
                interaction: {},
                approval: {},
                report: gateway,
            }),
        } as unknown as ChannelRegistryService,
        {minUpdateIntervalMs: options.minUpdateIntervalMs ?? 0, reconcileIntervalMs: 3_600_000},
    );

    return {
        listener,
        row,
        posts,
        updates,
        stops,
        setRun: (patch) => {
            run = {...run, ...patch} as WorkflowRunEntity;
        },
        setView: (next) => {
            view = next;
        },
        failNextPost: (error) => {
            postError = error;
        },
        failNextStop: (error) => {
            stopError = error;
        },
        blockNextPost: () => {
            let signalEntered: (() => void) | undefined;
            let releasePost: (() => void) | undefined;
            const entered = new Promise<void>((resolve) => {
                signalEntered = resolve;
            });
            const wait = new Promise<void>((resolve) => {
                releasePost = resolve;
            });
            postBlock = {
                entered: () => signalEntered?.(),
                wait,
            };
            return {
                entered,
                release: () => releasePost?.(),
            };
        },
    };
}

void test('first flush posts once and persists the message id', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 1);
    assert.equal(h.row.messageId, 'ts-1');
    assert.equal(h.row.revision, 1);
    assert.ok(h.row.renderDigest);
});

void test('an unchanged digest costs no channel call', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    await h.listener.flushNow('run-1');
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 1);
    assert.equal(h.updates.length, 0);
    assert.equal(h.row.revision, 1);
});

void test('a semantic change produces exactly one update', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    h.setView(reportView({
        status: 'waiting',
    }));
    await h.listener.flushNow('run-1');
    assert.equal(h.updates.length, 1);
    assert.equal(h.updates[0]?.messageId, 'ts-1');
    assert.equal(h.row.revision, 2);
});

void test('the rendered revision advances only with a real change', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    assert.equal(h.posts[0]?.text, 'report r1');
    h.setView(reportView({status: 'waiting'}));
    await h.listener.flushNow('run-1');
    assert.equal(h.updates[0]?.revision, 2);
});

void test('a terminal run updates and settles the report', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    h.setRun({status: 'completed', completionSequence: 1});
    h.setView(reportView({
        completionSequence: 1,
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
        totals: {total: 2, completed: 2, failed: 0, active: 0, pending: 0},
    }));
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'settled');
    assert.equal(h.updates.length, 1);
    assert.equal(h.stops.length, 0);
});

void test('an existing stream is stopped and converted without replacing its persisted ts', async () => {
    const h = harness({transportMode: 'slack_stream'});
    h.row.messageId = 'ts-old';
    h.setView(reportView({status: 'completed', completionSequence: 1}));
    h.failNextStop(new Error('An API error occurred: ratelimited'));

    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'active');
    assert.equal(h.row.messageId, 'ts-old');
    assert.equal(h.posts.length, 0);

    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 0);
    assert.equal(h.stops.length, 1);
    assert.equal(h.updates[0]?.messageId, 'ts-old');
    assert.equal(h.row.transportMode, 'legacy_message');
    assert.equal(h.row.state, 'settled');
});

void test('settling is decided by the view that was rendered, not a separately read run row', async () => {
    const h = harness();
    // The run row the listener reads can lag the view, which re-reads the run while building.
    // Settling must follow the view, otherwise the recorded observation would not describe what
    // was actually published and the reconcile sweep would compare against the wrong thing.
    h.setRun({status: 'running', completionSequence: 0});
    h.setView(reportView({
        status: 'completed',
        finishedAt: '2026-08-11T10:05:00.000Z',
        completionSequence: 1,
        totals: {total: 2, completed: 2, failed: 0, active: 0, pending: 0},
    }));
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 1);
    assert.equal(h.row.state, 'settled');
});

void test('a settled report is not claimed again', async () => {
    const h = harness();
    h.row.state = 'settled';
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 0);
});

void test('a run with no launch destination is marked unsupported, not retried', async () => {
    const h = harness();
    h.setRun({launchChannel: null, launchChannelId: null});
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'unsupported');
    assert.equal(h.posts.length, 0);
});

void test('an editable Slack report can be posted without a thread destination', async () => {
    const h = harness();
    h.setRun({launchThreadId: null});
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'active');
    assert.equal(h.posts.length, 1);
});

void test('legacy report rows continue through message post and update', async () => {
    const h = harness({transportMode: 'legacy_message'});
    await h.listener.flushNow('run-1');
    h.setView(reportView({status: 'waiting'}));
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 1);
    assert.equal(h.updates.length, 1);
    assert.equal(h.stops.length, 0);
});

void test('an unavailable view fails the report instead of looping', async () => {
    const h = harness();
    h.setView(null);
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'failed');
});

void test('a permanent channel error settles the report as failed', async () => {
    const h = harness();
    h.failNextPost(new Error('An API error occurred: channel_not_found'));
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'failed');
    assert.match(h.row.lastError ?? '', /channel_not_found/u);
});

void test('a rate-limit error retries and keeps the report active', async () => {
    const h = harness();
    h.failNextPost(new Error('An API error occurred: ratelimited'));
    await h.listener.flushNow('run-1');
    assert.equal(h.row.state, 'active');
    assert.equal(h.row.attempts, 1);
    await h.listener.flushNow('run-1');
    assert.equal(h.posts.length, 1);
    assert.equal(h.row.messageId, 'ts-1');
});

void test('two concurrent flushes post only one message', async () => {
    const h = harness();
    await Promise.all([h.listener.flushNow('run-1'), h.listener.flushNow('run-1')]);
    assert.equal(h.posts.length, 1);
});

void test('progress events are debounced into a single flush', async () => {
    const h = harness({minUpdateIntervalMs: 20});
    for (let index = 0; index < 5; index += 1) {
        h.listener.handleProgress({
            workflowRunId: 'run-1',
            workflowName: 'develop',
            status: 'running',
            completionSequence: 0,
            stateScope: 'develop',
            stepId: `s${index}`,
            stepStatus: 'started',
        });
    }
    await new Promise((resolve) => {
        setTimeout(resolve, 80);
    });
    assert.equal(h.posts.length, 1);
});

void test('a terminal progress event jumps the debounce queue', async () => {
    const h = harness({minUpdateIntervalMs: 5_000});
    h.listener.handleProgress({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        status: 'running',
        completionSequence: 0,
        stateScope: 'develop',
        stepId: 's0',
        stepStatus: 'started',
    });
    h.setRun({status: 'failed', completionSequence: 1});
    h.setView(reportView({status: 'failed', completionSequence: 1, errorSummary: 'boom'}));
    h.listener.handleProgress({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        status: 'failed',
        completionSequence: 1,
        stateScope: null,
        stepId: null,
        stepStatus: null,
    });
    await new Promise((resolve) => {
        setTimeout(resolve, 50);
    });
    assert.equal(h.posts.length, 1);
    assert.equal(h.row.state, 'settled');
});

void test('a terminal event received during an active render is flushed immediately afterwards', async () => {
    const h = harness();
    const blockedPost = h.blockNextPost();
    h.listener.handleProgress({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        status: 'running',
        completionSequence: 0,
        stateScope: 'develop',
        stepId: 's0',
        stepStatus: 'started',
    });
    await blockedPost.entered;

    h.setRun({status: 'completed', completionSequence: 1});
    h.setView(reportView({
        status: 'completed',
        completionSequence: 1,
        finishedAt: '2026-08-11T10:05:00.000Z',
        totals: {total: 2, completed: 2, failed: 0, active: 0, pending: 0},
    }));
    h.listener.handleProgress({
        workflowRunId: 'run-1',
        workflowName: 'develop',
        status: 'completed',
        completionSequence: 1,
        stateScope: null,
        stepId: null,
        stepStatus: null,
    });
    blockedPost.release();

    await new Promise((resolve) => {
        setTimeout(resolve, 50);
    });
    assert.equal(h.posts.length, 1);
    assert.equal(h.updates.length, 1);
    assert.equal(h.row.state, 'settled');
});

void test('digest recorded by the listener matches the contract helper', async () => {
    const h = harness();
    await h.listener.flushNow('run-1');
    assert.equal(h.row.renderDigest, workflowRunReportDigest(reportView()));
});

import type {MemoryCandidate} from '../memory-candidate';
import {
    clampText,
    memoryProjectionKey,
    projectionTags,
} from './memory-projection.contracts';

/**
 * Pure candidate builders — the whole content of a projection, with nothing
 * injected and nothing awaited, so what each tap actually writes is readable
 * and testable without a store.
 *
 * Stable object-like projections use `memoryProjectionKey`; append-only
 * assertions and episodes rely on the writer's deterministic idempotency key.
 * Every text is clamped to the contract's own maximum here rather than being
 * left to fail validation later, because a projection that throws is a
 * projection that silently writes nothing.
 */

export const EPISODE_ENTITY = 'Episode';
export const RUN_LESSON_ENTITY = 'RunLesson';
export const DECISION_ENTITY = 'Decision';
export const AUTOMATION_INTENT_ENTITY = 'AutomationIntent';

export const RUN_EPISODE_REF = 'run-episode';
export const RUN_LESSON_REF = 'run-lesson';

export type RunEpisodeInput = Readonly<{
    workflowName: string;
    workflowRunId: string;
    status: string;
    failed: boolean;
    error: string | null;
    scope: string;
    launchedBy: string | null;
    occurredAt: string;
    startedAt: string | null;
    triggerAncestry: readonly string[];
}>;

/**
 * What happened in one run, as a dated episode.
 *
 * Deliberately not a copy of the run: no inputs, no outputs, no step detail.
 * `workflow_runs` owns all of that and answers about it authoritatively, while
 * a copy here would be stale within the hour and wrong forever. What is worth
 * remembering is that this workflow ran, for whom, how it came out, and — when
 * it failed — the message, which is the part a person would recognise the next
 * time it happens. `runId` is the pointer back.
 */
export function buildRunEpisode(input: RunEpisodeInput): MemoryCandidate {
    const outcome = input.failed ? 'failed' : 'completed';
    const sentences = [
        `Workflow "${input.workflowName}" ran and ${outcome}.`,
        input.launchedBy === null
            ? `It ran in ${input.scope} scope.`
            : `It ran in ${input.scope} scope for ${input.launchedBy}.`,
        durationSentence(input.startedAt, input.occurredAt),
        input.triggerAncestry.length === 0
            ? null
            : `It was started by trigger ${input.triggerAncestry.join(' → ')}.`,
        input.failed && input.error !== null
            ? `It failed with: ${clampText(input.error, 1_500)}`
            : null,
        'Run history is authoritative for this run; this entry is the account of it.',
    ].filter((sentence): sentence is string => sentence !== null);

    return {
        ref: RUN_EPISODE_REF,
        entity: EPISODE_ENTITY,
        data: {
            title: clampText(`Workflow ${input.workflowName} ${outcome}`, 200),
            summary: clampText(sentences.join(' '), 8_000),
            occurredAt: input.occurredAt,
            participants: input.launchedBy === null ? [] : [clampText(input.launchedBy, 200)],
            runId: clampText(input.workflowRunId, 256),
            tags: projectionTags('workflow-run', input.workflowName, outcome),
            observedAt: input.occurredAt,
        },
        relations: [],
        externalEvidence: [{
            kind: 'workflow_run',
            locator: `workflow-run:${input.workflowRunId}`,
            externalId: input.workflowRunId,
            label: input.workflowName,
        }],
    };
}

export type RunLessonInput = Readonly<{
    workflowName: string;
    occurrences: number;
    runIds: readonly string[];
    error: string | null;
    observedAt: string;
    signature: string;
}>;

/**
 * The lesson a repeated failure is worth: it happened again, in the same way.
 *
 * Keyed by the failure signature rather than by a run, so the tenth identical
 * failure updates one entry rather than adding a tenth. It states no run
 * status — `runIds` is a pointer list and nothing more — and it recommends
 * looking rather than pretending to know a cause, because nothing here has read
 * the run.
 */
export function buildRunLesson(input: RunLessonInput): MemoryCandidate {
    const lesson = [
        `Workflow "${input.workflowName}" has failed the same way ${input.occurrences} times.`,
        input.error === null
            ? 'The failures share a message that was not captured.'
            : `The shared failure is: ${clampText(input.error, 1_500)}`,
        'A failure that repeats is a property of the workflow or its environment,'
        + ' not of any one run.',
    ].join(' ');

    return {
        ref: RUN_LESSON_REF,
        entity: RUN_LESSON_ENTITY,
        data: {
            key: memoryProjectionKey('workflow-failure', input.workflowName, input.signature),
            title: clampText(`Recurring failure in ${input.workflowName}`, 200),
            lesson: clampText(lesson, 8_000),
            trigger: clampText(
                `About to run, or debugging, the workflow "${input.workflowName}".`,
                2_000,
            ),
            recommendation: clampText(
                'Read the linked runs before rerunning: the same inputs have already produced'
                + ' this failure, so a retry without a change is expected to reproduce it.',
                4_000,
            ),
            workflowName: clampText(input.workflowName, 200),
            runIds: input.runIds.slice(-16).map((runId) => clampText(runId, 256)),
            tags: projectionTags('workflow-failure', input.workflowName, 'recurring'),
            observedAt: input.observedAt,
        },
        relations: [],
        externalEvidence: input.runIds.slice(-16).map((runId) => ({
            kind: 'workflow_run',
            locator: `workflow-run:${runId}`,
            externalId: runId,
            label: input.workflowName,
        })),
    };
}

export type ApprovalDecisionInput = Readonly<{
    waitRequestId: string;
    workflowName: string | null;
    subject: string;
    decision: 'approved' | 'rejected' | 'cancelled';
    comment: string;
    actor: string | null;
    resolvedAt: string;
    approvalLevel: string | null;
}>;

/**
 * What a person said when they were asked to approve something.
 *
 * Only ever built for a resolution that carried a written comment. A bare
 * approve or deny is a click, and a click is not a policy; remembering it would
 * produce entries that read, months later, as if the team had decided
 * something. The statement says in its own words that it is a record of one
 * moment and not a licence, because the entry will be recalled without this
 * code beside it, and "X was approved" is exactly the sentence an agent would
 * otherwise reuse as authorization for the next X.
 */
export function buildApprovalDecision(input: ApprovalDecisionInput): MemoryCandidate {
    const statement = [
        `When asked to approve ${input.subject}`,
        input.workflowName === null ? '' : ` in workflow "${input.workflowName}"`,
        `, ${input.actor ?? 'the approver'} ${input.decision} it and said:`,
        ` "${clampText(input.comment, 2_000)}".`,
        ' This records what was said on that occasion. It is not authorization for any'
        + ' future action, and the same request must be approved again on its own merits.',
    ].join('');

    return {
        ref: 'approval-decision',
        entity: DECISION_ENTITY,
        data: {
            statement: clampText(statement, 8_000),
            decidedAt: input.resolvedAt,
            ...(input.actor === null ? {} : {decidedBy: clampText(input.actor, 200)}),
            alternatives: [],
            tags: projectionTags(
                'approval',
                input.decision,
                input.workflowName,
                input.approvalLevel,
            ),
            observedAt: input.resolvedAt,
        },
        attribute: memoryProjectionKey('approval-decision', input.waitRequestId),
        subject: {kind: 'team'},
        relations: [],
        externalEvidence: [{
            kind: 'approval',
            locator: `approval:${input.waitRequestId}`,
            externalId: input.waitRequestId,
        }],
    };
}

export type IntegrationEpisodeInput = Readonly<{
    provider: string;
    triggerType: string;
    /** Stable per delivered event, so a redelivery converges. */
    correlationId: string;
    /** The issue key, repository path, or whatever the event is about. */
    subject: string;
    detail: string | null;
    occurredAt: string;
    workflowName: string;
    workflowRunId: string;
}>;

/**
 * Orientation from a Jira or SCM webhook: what happened, to what, when.
 *
 * An `Episode` rather than a `Task` or a repository record on purpose. A record
 * keyed by the issue would be a mirror of the tracker — it would carry a status
 * that goes stale and that the tracker already answers correctly — while an
 * episode is a thing that happened at a time and stays true. The subject is
 * carried in the tags so a search for the issue key or the repository finds
 * every episode about it.
 */
export function buildIntegrationEpisode(input: IntegrationEpisodeInput): MemoryCandidate {
    const summary = [
        `${input.provider} reported "${input.triggerType}" for ${input.subject}.`,
        input.detail === null ? null : clampText(input.detail, 2_000),
        `Sprout ran workflow "${input.workflowName}" in response.`,
        `${input.provider} is authoritative for the current state of ${input.subject}.`,
    ].filter((sentence): sentence is string => sentence !== null).join(' ');

    return {
        ref: 'integration-episode',
        entity: EPISODE_ENTITY,
        data: {
            title: clampText(`${input.triggerType}: ${input.subject}`, 200),
            summary: clampText(summary, 8_000),
            occurredAt: input.occurredAt,
            participants: [],
            runId: clampText(input.workflowRunId, 256),
            tags: projectionTags(input.provider, input.triggerType, input.subject),
            observedAt: input.occurredAt,
        },
        relations: [],
        externalEvidence: [{
            kind: input.provider,
            locator: `${input.provider}:${input.correlationId}`,
            externalId: input.correlationId,
            label: input.subject,
        }],
    };
}

export type AutomationIntentInput = Readonly<{
    scheduleId: string;
    scheduleName: string;
    workflowName: string;
    scheduleKind: string;
    cadence: string | null;
    status: string;
    observedAt: string;
}>;

/**
 * The standing intention behind a schedule.
 *
 * The intention is the durable part — someone decided this should happen
 * without being asked each time — and it is what an agent needs to answer "is
 * anything already watching this?". Whether the schedule is armed right now is
 * not durable: the scheduler owns it, and it is written here only as
 * `statusRaw` beside its `observedAt`, `volatility: 'live'`, so it expires
 * instead of being quoted next year as a fact.
 */
export function buildAutomationIntent(input: AutomationIntentInput): MemoryCandidate {
    const intent = [
        `Run workflow "${input.workflowName}" automatically${
            input.cadence === null ? '' : `, ${input.cadence}`
        }, without anyone asking each time.`,
        `The schedule is named "${input.scheduleName}".`,
        'The scheduler is authoritative for whether it is armed right now.',
    ].join(' ');

    return {
        ref: 'automation-intent',
        entity: AUTOMATION_INTENT_ENTITY,
        data: {
            key: memoryProjectionKey('schedule', input.scheduleName, input.scheduleId),
            title: clampText(`Scheduled: ${input.scheduleName}`, 200),
            intent: clampText(intent, 4_000),
            mechanism: input.scheduleKind === 'external_trigger' ? 'trigger' : 'schedule',
            targetRef: clampText(`schedule:${input.scheduleId}`, 256),
            statusRaw: clampText(input.status, 32),
            tags: projectionTags('schedule', input.workflowName, input.scheduleKind),
            observedAt: input.observedAt,
        },
        relations: [],
        externalEvidence: [{
            kind: 'schedule',
            locator: `schedule:${input.scheduleId}`,
            externalId: input.scheduleId,
            label: input.workflowName,
        }],
    };
}

function durationSentence(startedAt: string | null, finishedAt: string): string | null {
    if (startedAt === null) return null;
    const started = Date.parse(startedAt);
    const finished = Date.parse(finishedAt);
    if (Number.isNaN(started) || Number.isNaN(finished) || finished < started) return null;
    const seconds = Math.round((finished - started) / 1_000);
    return `It took about ${seconds} seconds.`;
}

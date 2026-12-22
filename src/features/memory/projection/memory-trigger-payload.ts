import {
    clampText,
    isRecord,
    readString,
} from './memory-projection.contracts';

/**
 * Reading a trigger-launched run back into the facts the webhook carried.
 *
 * The integration packages normalize their webhooks into typed events, but the
 * dispatcher does not publish those events to anything a listener can subscribe
 * to — it maps them through the trigger's own `inputMapping` and launches a
 * workflow. What survives on the committed run is therefore two things: the
 * caller context, which the dispatcher writes and whose shape is fixed
 * (`{trigger: {id, provider, type, correlationId, eventId}}`), and the mapped
 * inputs, whose keys are chosen by whoever configured the trigger.
 *
 * The caller context is read strictly. The inputs are read by looking for a
 * short, ordered list of conventional names — nothing is invented when none of
 * them is present, and the correlation id, which the packages derive from the
 * subject itself, is the fallback identity.
 */

export type TriggerLaunch = Readonly<{
    id: string;
    provider: string;
    type: string;
    correlationId: string;
    eventId: string | null;
}>;

/** The providers whose events this batch knows how to read. */
export const PROJECTED_TRIGGER_PROVIDERS = ['jira', 'gitlab'] as const;

export type ProjectedTriggerProvider = typeof PROJECTED_TRIGGER_PROVIDERS[number];

export function isProjectedProvider(value: string): value is ProjectedTriggerProvider {
    return (PROJECTED_TRIGGER_PROVIDERS as readonly string[]).includes(value);
}

export function readTriggerLaunch(
    callerContext: Readonly<Record<string, unknown>>,
): TriggerLaunch | null {
    const trigger = callerContext.trigger;
    if (!isRecord(trigger)) return null;
    const id = readString(trigger.id);
    const provider = readString(trigger.provider);
    const type = readString(trigger.type);
    const correlationId = readString(trigger.correlationId);
    if (id === null || provider === null || type === null || correlationId === null) return null;
    return {id, provider, type, correlationId, eventId: readString(trigger.eventId)};
}

/**
 * Keys a trigger mapping conventionally uses for the thing an event is about,
 * most specific first. Ordering matters: an issue key identifies a Jira event
 * better than a title does, and a repository path identifies an SCM event
 * better than a branch does.
 */
const SUBJECT_KEYS: readonly string[] = [
    'issueKey',
    'issue_key',
    'issueId',
    'taskKey',
    'projectPath',
    'project_path',
    'repositoryPath',
    'repository',
    'repoPath',
    'repo',
    'mergeRequestIid',
    'alertName',
    'alertname',
    'key',
    'branch',
];

/** Keys holding the human-readable half: what the event says about the subject. */
const DETAIL_KEYS: readonly string[] = [
    'summary',
    'title',
    'description',
    'message',
    'statusName',
    'status',
    'state',
];

/** One nesting level is searched under these, where mappings usually group. */
const NESTED_ROOTS: readonly string[] = ['alert', 'issue', 'event', 'payload', 'project'];

export function triggerSubject(inputs: Readonly<Record<string, unknown>>): string | null {
    return firstValue(inputs, SUBJECT_KEYS);
}

export function triggerDetail(inputs: Readonly<Record<string, unknown>>): string | null {
    return firstValue(inputs, DETAIL_KEYS);
}

/**
 * A readable identity when the mapping exposed none.
 *
 * The correlation key is built by the integration package out of the subject's
 * own identifiers, such as a Jira event type and issue. It identifies the
 * subject even though it does not name it, and keeps repeated deliveries stable.
 */
export function correlationLabel(correlationId: string): string {
    const withoutPrefix = correlationId.includes(':')
        ? correlationId.slice(correlationId.indexOf(':') + 1)
        : correlationId;
    const label = withoutPrefix.trim().length > 0 ? withoutPrefix : correlationId;
    return clampText(label, 120);
}

function firstValue(
    inputs: Readonly<Record<string, unknown>>,
    keys: readonly string[],
): string | null {
    for (const key of keys) {
        const direct = readString(inputs[key]);
        if (direct !== null) return clampText(direct, 500);
    }
    for (const root of NESTED_ROOTS) {
        const nested = inputs[root];
        if (!isRecord(nested)) continue;
        for (const key of keys) {
            const value = readString(nested[key]);
            if (value !== null) return clampText(value, 500);
        }
    }
    return null;
}

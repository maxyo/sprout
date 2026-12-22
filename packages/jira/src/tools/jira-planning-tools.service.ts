import {decodeStoredPlan} from '../domain/jira-stored-plan-codec';
import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {TaskSchema, TechnicalPlanSchema, type HashValue} from '@sprout/core/contracts';
import {sha256Rfc8785} from '@sprout/core/domain';
import {
    SproutWorkflowFailureError,
    Tool,
    type SproutWorkflowToolContext,
} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {readErrorStatus, type JiraIssueSummary, type JsonRecord} from '../contracts/common';
import {
    JIRA_STORED_PLAN_PROPERTY,
    JiraStoredPlanSchema,
    ObserveIssueInputSchema,
    ObserveIssueOutputSchema,
    type JiraStoredPlanEdits,
    type JiraStoredPlanValue,
    type RelatedSource,
    type TaskGap,
} from '../contracts/planning.schemas';
import {
    blockTextLines,
    sproutExpandTextLines,
    stripSproutExpands,
} from '../domain/jira-adf-document';
import {comparePlanBlockText, NO_EDITS} from '../domain/jira-line-diff';
import {renderPlanBlocks} from '../domain/jira-plan-block';
import {
    asRecord,
    extractAdfText,
    readString,
} from '../domain/jira-value.utils';
import {JiraClientService} from '../integrations/jira-client.service';

export const JIRA_PLANNING_TOOL_IDS = {
    observeIssue: 'observe_jira_issue',
} as const;

const JIRA_INTEGRATION_IDS = ['jira'] as const;

const SLUG_MAX_LENGTH = 48;

const CONFLUENCE_URL_PATTERN = /\/(wiki|confluence)\//iu;
const REPOSITORY_URL_PATTERN = /\/(-\/tree|-\/blob|tree|blob)\/|\.git(?:$|\?)/u;

/**
 * Reads one Jira issue as a planning task.
 *
 * The issue is the only source: every field of the produced task is something
 * the ticket states. What it does not state is reported in `gaps` rather than
 * filled in — a planner can plan around a declared gap, but a fabricated
 * acceptance criterion would silently become a requirement nobody agreed to.
 *
 * Everything downstream of this observation — whether the ticket is plannable,
 * whether it moved while the plan was written, how the outcome reads — is a JavaScript
 * projection in the workflow, not a Tool here: none of it touches Jira.
 */
@Injectable()
export class JiraPlanningTools {
    public constructor(private readonly jira: JiraClientService) {}

    @Tool({
        name: JIRA_PLANNING_TOOL_IDS.observeIssue,
        description: 'Observe a Jira issue as a Jira-backed planning task.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: ['jira-develop', 'jira-plan-task']},
        input: ObserveIssueInputSchema,
        output: ObserveIssueOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async observeIssue(
        rawInput: unknown,
        context: SproutWorkflowToolContext,
    ): Promise<z.infer<typeof ObserveIssueOutputSchema>> {
        const input = ObserveIssueInputSchema.parse(rawInput);
        const observedAt = requireRunStart(context, JIRA_PLANNING_TOOL_IDS.observeIssue);
        const issue = await this.readIssue(context, input.issueKey);
        const remoteLinks = await this.jira.getRemoteLinks(context, input.issueKey);

        const {key, taskKey, title, description, relatedSources, gaps, task} =
            normalizeJiraTask(issue, remoteLinks, input.issueKey);

        const storedPlan = await this.readStoredPlan(context, input.issueKey, taskKey);
        const taskSnapshotHash = calculateCanonicalTaskHash(task);
        // Hash what the issue states, not what Sprout published back into it:
        // the raw description document would otherwise carry the previous plan.
        const {descriptionDocument: _descriptionDocument, ...observedIssue} = issue;
        const sourceSnapshotHash = rawJsonHash({
            issue: {...observedIssue, description},
            remoteLinks,
        });
        return ObserveIssueOutputSchema.parse({
            task,
            guard: {
                id: deterministicUuid({taskKey, kind: 'guard', sourceSnapshotHash}),
                taskKey,
                taskSnapshotHash,
                sourceReference: {
                    id: deterministicUuid({taskKey, kind: 'source-reference'}),
                    kind: 'task',
                    taskKey,
                },
                expectedVersion: {kind: 'content_hash', value: sourceSnapshotHash},
                sourceSnapshotHash,
                observedAt,
            },
            relatedSources,
            gaps,
            issueUrl: readString(issue.webUrl) ?? '',
            slug: issueSlug(title, key),
            storedPlan,
            storedPlanEdits: storedPlanEdits(storedPlan, issue.descriptionDocument),
        });
    }

    /**
     * The machine-readable plan the issue carries, or `null`.
     *
     * The property is read defensively on purpose: it is written by an older
     * version of this package, it may have been edited by hand, and it may
     * belong to a task that has since been rewritten. Every one of those is
     * "there is no usable stored plan" rather than a failed observation, so the
     * caller only ever sees a plan that validates and names this exact task.
     *
     * It deliberately touches neither hash. `sourceSnapshotHash` covers what the
     * issue states and `taskSnapshotHash` covers the task derived from it; a
     * plan Sprout stored back is neither, and folding it in would make every
     * publication invalidate the plan it just published.
     */
    private async readStoredPlan(
        context: SproutWorkflowToolContext,
        issueKey: string,
        taskKey: string,
    ): Promise<JiraStoredPlanValue | null> {
        const value = await this.jira.getIssueProperty(
            context,
            issueKey,
            JIRA_STORED_PLAN_PROPERTY,
        );
        if (value === null) return null;
        const envelope = JiraStoredPlanSchema.safeParse(decodeStoredPlan(value));
        if (!envelope.success) return null;
        // The envelope carries the plan behind a contract reference, which the
        // exported Zod leaves as `unknown`: only the engine resolves it. The
        // plan therefore has to be validated here against its own contract, or
        // a hand-edited property would fail this Tool's output validation
        // instead of reading as "no usable stored plan".
        const stored = envelope.data as Omit<JiraStoredPlanValue, 'plan'> & {plan: unknown};
        const plan = TechnicalPlanSchema.safeParse(stored.plan);
        if (!plan.success || plan.data.taskKey !== taskKey) return null;
        if (stored.version === 2) {
            const task = TaskSchema.safeParse(stored.task);
            if (!task.success || task.data.key !== taskKey || stored.sourceHash === undefined
                || stored.normalizationVersion !== 1
                || calculateCanonicalTaskHash(task.data).digest !== plan.data.taskSnapshotHash.digest) {
                return null;
            }
            return {...stored, task: task.data, plan: plan.data};
        }
        return {...stored, plan: plan.data};
    }

    private async readIssue(
        context: SproutWorkflowToolContext,
        issueKey: string,
    ): ReturnType<JiraClientService['getIssue']> {
        try {
            return await this.jira.getIssue(context, issueKey, {
                includeDescriptionDocument: true,
            });
        } catch (error) {
            const status = readErrorStatus(error);
            if (status === 404 || status === 403 || status === 401) {
                notObservable(
                    'jira_issue_not_accessible',
                    `Jira issue "${issueKey}" is not readable with the bound connection.`,
                    error,
                );
            }
            throw error;
        }
    }
}

function notObservable(code: string, message: string, cause?: unknown): never {
    throw new SproutWorkflowFailureError(message, {
        kind: 'assertion',
        code,
        retryable: false,
        sideEffectState: 'none',
    }, cause);
}

function requireRunStart(context: SproutWorkflowToolContext, toolId: string): string {
    const startedAt = context.origin.workflow.runStartedAt;
    if (startedAt === null) {
        throw new TypeError(`${toolId} requires the exact run start instant.`);
    }
    return startedAt;
}

/**
 * The description with Sprout's own published block taken out.
 *
 * Everything the planner is told about the ticket derives from this string —
 * the task description, the gap detection and, through `collectRelatedSources`,
 * the documents that get fetched. Leaving the block in would feed a previous
 * run's plan back as if the ticket stated it, and every URL that plan mentions
 * would return as a document the ticket links.
 */
export function normalizeJiraTask(
    issue: JiraIssueSummary,
    remoteLinks: readonly JsonRecord[],
    issueKey: string,
) {
    const key = readString(issue.key) ?? issueKey;
    const taskKey = `jira:${key}`;
    const title = textOf(issue.summary) || key;
    const description = authoredDescription(issue).trim();
    const relatedSources = collectRelatedSources(remoteLinks.filter(link => !isGitlabDeliveryLink(link)), description);
    const references = [
        ...linkedIssueKeys(issue.issuelinks).map((linked) => ({
            id: deterministicUuid({taskKey, kind: 'task', linked}),
            kind: 'task' as const,
            taskKey: `jira:${linked}`,
        })),
        ...relatedSources
            .filter((source) => source.url.startsWith('https://'))
            .map((source) => ({
                id: deterministicUuid({taskKey, kind: 'url', url: source.url}),
                kind: 'url' as const,
                url: source.url,
            })),
    ];

    const gaps: TaskGap[] = [];
    if (description === '') gaps.push('no_description');
    // Jira has no acceptance-criteria field, and parsing prose for one
    // would be a guess. An empty list plus a declared gap is the honest
    // report; the planner decides whether it can proceed.
    gaps.push('no_acceptance_criteria');
    if (readString(asRecord(issue.reporter).accountId) === null) gaps.push('no_reporter');

    const task = {
        key: taskKey,
        title,
        description,
        target: null,
        acceptanceCriteria: [],
        requirements: [],
        constraints: [],
        decisions: [],
        dependencies: issueDependencies(taskKey, issue.issuelinks),
        references,
        artifacts: [],
        openQuestions: [],
    };
    return {key, taskKey, title, description, relatedSources, gaps, task: TaskSchema.parse(task)};
}

function authoredDescription(issue: JiraIssueSummary): string {
    if (issue.descriptionDocument === undefined) return issue.description;
    const {doc, removed} = stripSproutExpands(issue.descriptionDocument);
    return removed === 0 ? issue.description : extractAdfText(doc);
}

/**
 * What a person changed in the published plan block, relative to the plan the
 * issue stores.
 *
 * Three states read as "nothing to say", and all three matter. No stored plan
 * means there is no authoritative rendering to compare against. No description
 * document means Jira handed back only the flattened text, which cannot be
 * matched to a block. And a description that carries no Sprout block at all is
 * not an emptied plan: reporting a deleted block as "every step was removed"
 * would turn a cleaned-up ticket into a request to drop the whole plan.
 */
function storedPlanEdits(
    stored: JiraStoredPlanValue | null,
    descriptionDocument: unknown,
): JiraStoredPlanEdits {
    if (stored === null || descriptionDocument === undefined) return NO_EDITS;
    const published = sproutExpandTextLines(descriptionDocument);
    if (published === null) return NO_EDITS;
    return comparePlanBlockText(blockTextLines(renderPlanBlocks(stored.plan)), published);
}

function collectRelatedSources(
    remoteLinks: readonly JsonRecord[],
    description: string,
): RelatedSource[] {
    const sources = new Map<string, RelatedSource>();
    for (const link of remoteLinks) {
        const object = asRecord(link.object);
        const url = readString(object.url);
        if (url === null) continue;
        const title = readString(object.title) ?? url;
        sources.set(url, {kind: classifyUrl(url), title, url});
    }
    for (const url of descriptionUrls(description)) {
        if (sources.has(url)) continue;
        sources.set(url, {kind: classifyUrl(url), title: url, url});
    }
    return [...sources.values()].slice(0, 64);
}

function isGitlabDeliveryLink(link: JsonRecord): boolean {
    const object = asRecord(link.object);
    const url = readString(object.url);
    if (link.relationship !== 'mentioned on' || asRecord(object.icon).title !== 'GitLab' || url === null) return false;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && /\/-\/merge_requests\/\d+\/?$/u.test(parsed.pathname);
    } catch {
        return false;
    }
}

function classifyUrl(url: string): RelatedSource['kind'] {
    if (CONFLUENCE_URL_PATTERN.test(url)) return 'confluence';
    if (REPOSITORY_URL_PATTERN.test(url)) return 'repository';
    return 'web';
}

function descriptionUrls(description: string): string[] {
    const matches = description.match(/https:\/\/[^\s<>()"']+/gu);
    if (matches === null) return [];
    return [...new Set(matches.map((url) => url.replace(/[.,;:]+$/u, '')))];
}

function linkedIssueKeys(issuelinks: readonly JsonRecord[]): string[] {
    const keys = new Set<string>();
    for (const link of issuelinks) {
        for (const side of ['inwardIssue', 'outwardIssue'] as const) {
            const key = readString(asRecord(link[side]).key);
            if (key !== null) keys.add(key);
        }
    }
    return [...keys];
}

function issueDependencies(
    taskKey: string,
    issuelinks: readonly JsonRecord[],
): Array<{taskKey: string; relation: 'blocks' | 'blocked_by' | 'relates_to'}> {
    const byKey = new Map<string, 'blocks' | 'blocked_by' | 'relates_to'>();
    for (const link of issuelinks) {
        const type = asRecord(link.type);
        const name = (readString(type.name) ?? '').toLowerCase();
        const outward = readString(asRecord(link.outwardIssue).key);
        const inward = readString(asRecord(link.inwardIssue).key);
        // Only the "blocks" link type carries a direction Sprout models; every
        // other Jira link type is a relation without ordering.
        if (name === 'blocks') {
            if (outward !== null) byKey.set(outward, 'blocks');
            if (inward !== null) byKey.set(inward, 'blocked_by');
            continue;
        }
        for (const key of [outward, inward]) {
            if (key !== null && !byKey.has(key)) byKey.set(key, 'relates_to');
        }
    }
    return [...byKey.entries()]
        .map(([key, relation]) => ({taskKey: `jira:${key}`, relation}))
        .filter((dependency) => dependency.taskKey !== taskKey);
}

/**
 * A branch-safe slug for the issue.
 *
 * A summary written entirely in a non-Latin script leaves nothing to slug, so
 * the issue key takes over. That is a readable branch name, and it is stable —
 * which matters more here than carrying the words across.
 */
function issueSlug(summary: string, issueKey: string): string {
    const fromSummary = slugify(summary);
    if (fromSummary !== '') return fromSummary;
    const fromKey = slugify(issueKey);
    return fromKey === '' ? 'task' : fromKey;
}

function slugify(value: string): string {
    return value
        // NFKD splits an accented letter into a base letter plus a combining
        // mark. Dropping the marks keeps "café" as "cafe" instead of letting
        // the mark become a separator.
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .slice(0, SLUG_MAX_LENGTH)
        .replace(/^-+|-+$/gu, '');
}

function textOf(value: unknown): string {
    return (readString(value) ?? '').trim();
}

function stableJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
}

function rawJsonHash(value: unknown): HashValue {
    return {
        algorithm: 'sha256',
        canonicalization: 'rfc8785',
        digest: sha256Rfc8785(value),
        valueType: jsonValueType(value),
        normalization: 'raw_json',
        effectiveSchemaId: null,
    };
}

function jsonValueType(value: unknown): HashValue['valueType'] {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'string') return 'string';
    return 'object';
}

function deterministicUuid(value: unknown): string {
    const bytes = createHash('sha256').update(stableJson(value)).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-`
        + `${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const __testing = {
    classifyUrl,
    storedPlanEdits,
    collectRelatedSources,
    descriptionUrls,
    issueDependencies,
    issueSlug,
};

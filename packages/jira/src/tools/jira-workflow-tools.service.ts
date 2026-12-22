import {Injectable} from '@nestjs/common';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {
    SproutWorkflowFailureError,
    Tool,
    type SproutMutationToolContext,
} from '@sprout/sdk';
import {
    readErrorStatus,
    type JiraInvocationContext,
    type JiraIssueComment,
    type JiraIssueSummary,
} from '../contracts/common';
import {
    adfJsonSize,
    buildSproutExpandNode,
    buildSproutProgressExpand,
    isSproutProgressExpand,
    spliceSproutExpand,
    spliceSproutProgressExpand,
    sproutExpandIdentity,
} from '../domain/jira-adf-document';
import {encodeStoredPlan} from '../domain/jira-stored-plan-codec';
import {renderPlanBlocks} from '../domain/jira-plan-block';
import {
    asRecord,
    buildAdfDocument,
    readString,
    recordArray,
    sameText,
} from '../domain/jira-value.utils';
import {
    JiraEnsureRelatedLinkInputSchema,
    JiraEnsureRelatedLinkOutputSchema,
    JiraUpsertDescriptionBlockInputSchema,
    JiraUpsertDescriptionBlockOutputSchema,
    JiraWorkflowCommentInputSchema,
    JiraWorkflowCommentOutputSchema,
    JiraProgressBlockInputSchema,
    JiraProgressBlockOutputSchema,
    JiraWorkBreakdownInputSchema,
    JiraWorkBreakdownOutputSchema,
    type JiraUpsertDescriptionBlockInput,
    type JiraWorkBreakdownOutput,
    type JiraWorkflowCommentInput,
} from '../contracts/workflow.schemas';
import {JIRA_STORED_PLAN_PROPERTY} from '../contracts/planning.schemas';
import {JiraClientService} from '../integrations/jira-client.service';
import {toJiraDocument} from '../integrations/jira-sdk-request';
import {JiraMutationTools} from './jira-mutation-tools.service';
import {normalizeJiraTask} from './jira-planning-tools.service';

function issueLinkMatches(link: unknown, relatedIssueKey: string, linkType: string): boolean {
    const source = asRecord(link);
    const inward = asRecord(source.inwardIssue);
    const outward = asRecord(source.outwardIssue);
    const type = asRecord(source.type);
    const linkedKey = readString(inward.key) ?? readString(outward.key) ?? '';
    const names = [type.name, type.inward, type.outward]
        .map(readString)
        .filter((name): name is string => name !== null);
    return sameText(linkedKey, relatedIssueKey)
        && names.some((name) => sameText(name, linkType));
}

function issueHasLink(issue: JiraIssueSummary, relatedIssueKey: string, linkType: string): boolean {
    return recordArray(issue.issuelinks)
        .some((link) => issueLinkMatches(link, relatedIssueKey, linkType));
}

@Injectable()
export class JiraWorkflowQueryService {
    public constructor(private readonly jira: JiraClientService) {}

    public async findWorkflowComment(
        context: JiraInvocationContext,
        issueKey: string,
        marker: string,
    ): Promise<JiraIssueComment | null> {
        const matching = (await this.jira.getComments(context, issueKey))
            .map((item) => this.jira.normalizeComment(item))
            .filter((comment) => comment.text.includes(marker));
        if (matching.length > 1) {
            rejectKnownMutation(
                'jira.workflow_comment_marker_conflict',
                `Jira workflow marker matched multiple comments on ${issueKey}; refusing mutation.`,
            );
        }
        return matching[0] ?? null;
    }

    public async upsertWorkflowComment(
        context: SproutMutationToolContext,
        input: JiraWorkflowCommentInput,
    ): Promise<Readonly<{
        action: 'created' | 'updated';
        commentId: string | null;
        comment: JiraIssueComment;
    }>> {
        const existing = await this.findWorkflowComment(
            context,
            input.issueKey,
            input.marker,
        );
        const text = input.text.includes(input.marker)
            ? input.text
            : `${input.marker}\n${input.text}`;
        if (existing?.id) {
            const updated = asRecord(await (await this.jira.sdk(context, {
                idempotencyKey: context.action.idempotencyKey,
            })).issueComments.updateComment({
                issueIdOrKey: input.issueKey,
                id: existing.id,
                body: toJiraDocument(buildAdfDocument(text)),
            }));
            return {
                action: 'updated',
                commentId: existing.id,
                comment: this.jira.normalizeComment(updated),
            };
        }
        const created = asRecord(await (await this.jira.sdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        })).issueComments.addComment({
            issueIdOrKey: input.issueKey,
            comment: toJiraDocument(buildAdfDocument(text)),
        }));
        return {
            action: 'created',
            commentId: readString(created.id),
            comment: this.jira.normalizeComment(created),
        };
    }
}

const JIRA_INTEGRATION_IDS = ['jira'] as const;

/**
 * Jira caps a text field at this many characters of serialized ADF — the JSON,
 * not the visible text. Over it the edit comes back as an opaque 400.
 */
const JIRA_TEXT_FIELD_LIMIT = 32_767;

/**
 * Statuses that mean the edit definitively did not happen: a rejected document,
 * a missing permission, a gone issue, a conflicting update. Everything else —
 * 5xx, throttling, a timeout — leaves the outcome genuinely unknown and must
 * stay ambiguous.
 */
const DETERMINISTIC_EDIT_REFUSALS = [400, 401, 403, 404, 409, 422];

const JIRA_ISSUE_PROPERTY_LIMIT = 32_768;

/**
 * Key-ordered JSON, so a property Jira handed back compares equal to the value
 * about to be written. Jira preserves the object it stored, but nothing in the
 * contract promises key order across a round trip.
 */
function stableJsonText(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableJsonText).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
        .map(([key, item]) => `${JSON.stringify(key)}:${stableJsonText(item)}`)
        .join(',')}}`;
}

function rejectKnownMutation(code: string, message: string, cause?: unknown): never {
    throw new SproutWorkflowFailureError(message, {
        kind: 'assertion',
        code,
        retryable: false,
        sideEffectState: 'none',
    }, cause);
}

/**
 * A breakdown keeps going past an item Jira deterministically refuses (a
 * missing issue type, a required field, a forbidden parent) and reports it on
 * that item. An unknown outcome still throws, so the action is reconciled and
 * replayed through the per-item idempotency labels.
 */
async function refusalAsError<T>(
    operation: () => Promise<T>,
): Promise<{value: T} | {error: string}> {
    try {
        return {value: await operation()};
    } catch (error) {
        const status = readErrorStatus(error);
        if (status === null || !DETERMINISTIC_EDIT_REFUSALS.includes(status)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        return {error: message.length > 1_000 ? `${message.slice(0, 999)}…` : message};
    }
}

@Injectable()
export class JiraWorkflowTools {
    public constructor(
        private readonly jira: JiraClientService,
        private readonly mutations: JiraMutationTools,
        private readonly queries: JiraWorkflowQueryService,
    ) {}

    @Tool({
        name: 'ensure_jira_related_link',
        description: 'Ensure the exact related Jira issue link exists.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: JiraEnsureRelatedLinkInputSchema,
        output: JiraEnsureRelatedLinkOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async ensureRelatedLink(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = JiraEnsureRelatedLinkInputSchema.parse(rawInput);
        const toolCall = {
            toolId: 'link_jira_issues',
            input: {
                inwardIssue: input.relatedIssueKey,
                outwardIssue: input.issueKey,
                linkType: input.linkType,
            },
        };
        if (sameText(input.issueKey, input.relatedIssueKey)) {
            return JiraEnsureRelatedLinkOutputSchema.parse({
                ...input,
                status: 'skipped',
                toolCall: null,
                reason: 'Issue cannot be linked to itself.',
            });
        }
        const issue = await this.jira.getIssue(context, input.issueKey);
        if (issueHasLink(issue, input.relatedIssueKey, input.linkType)) {
            return JiraEnsureRelatedLinkOutputSchema.parse({
                ...input,
                status: 'existing',
                toolCall: null,
                reason: null,
            });
        }
        if (input.dryRun) {
            return JiraEnsureRelatedLinkOutputSchema.parse({
                ...input,
                status: 'planned',
                toolCall,
                reason: null,
            });
        }
        await this.mutations.linkIssues({
            inwardIssue: input.relatedIssueKey,
            outwardIssue: input.issueKey,
            linkType: input.linkType,
        }, context);
        const updatedIssue = await this.jira.getIssue(context, input.issueKey);
        if (!issueHasLink(updatedIssue, input.relatedIssueKey, input.linkType)) {
            throw new Error('Jira related issue link is not visible after mutation.');
        }
        return JiraEnsureRelatedLinkOutputSchema.parse({
            ...input,
            status: 'created',
            toolCall,
            reason: null,
        });
    }

    @Tool({
        name: 'create_jira_work_breakdown',
        description: 'Create an epic, one issue per work item under it and blocking links between the issues as one '
            + 'approved, idempotent action. Items Jira refuses are reported per item instead of failing the rest.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['workflow'],
        input: JiraWorkBreakdownInputSchema,
        output: JiraWorkBreakdownOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async createWorkBreakdown(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraWorkBreakdownOutput> {
        const input = JiraWorkBreakdownInputSchema.parse(rawInput);
        const itemContext = (item: string): SproutMutationToolContext => ({
            ...context,
            action: {...context.action, idempotencyKey: `${context.action.idempotencyKey}:${item}`},
        });
        const base = {project: input.project, labels: input.labels};
        let epic: JiraWorkBreakdownOutput['epic'] = null;
        const epicRequest = input.epic;
        if (epicRequest !== null) {
            const created = await refusalAsError(() => this.mutations.createIssue(
                {...base, ...epicRequest},
                itemContext('epic'),
            ));
            epic = 'error' in created
                ? {key: null, url: null, error: created.error}
                : {key: created.value.key, url: created.value.webUrl, error: null};
        }
        const parentKey = epic?.key ?? null;
        const issues: JiraWorkBreakdownOutput['issues'] = [];
        for (const [index, issue] of input.issues.entries()) {
            const request = {...base, ...issue};
            const create = (parent: string | null) => refusalAsError(() => this.mutations.createIssue(
                parent === null ? request : {...request, parentKey: parent},
                itemContext(`issue:${String(index)}`),
            ));
            let parented = parentKey !== null;
            let created = await create(parentKey);
            if ('error' in created && parentKey !== null) {
                parented = false;
                created = await create(null);
            }
            issues.push('error' in created
                ? {index, key: null, url: null, parented: false, error: created.error}
                : {index, key: created.value.key, url: created.value.webUrl, parented, error: null});
        }
        const links: JiraWorkBreakdownOutput['links'] = [];
        for (const link of input.links) {
            const blocker = issues[link.blocker]?.key ?? null;
            const blocked = issues[link.blocked]?.key ?? null;
            if (blocker === null || blocked === null) {
                links.push({...link, linked: false, error: 'An issue of the link was not created.'});
                continue;
            }
            const linked = await refusalAsError(() => this.mutations.linkIssues({
                inwardIssue: blocker,
                outwardIssue: blocked,
                linkType: input.linkType,
            }, itemContext(`link:${String(link.blocker)}-${String(link.blocked)}`)));
            links.push('error' in linked
                ? {...link, linked: false, error: linked.error}
                : {...link, linked: true, error: null});
        }
        return JiraWorkBreakdownOutputSchema.parse({ok: true, epic, issues, links});
    }

    @Tool({
        name: 'upsert_jira_workflow_comment',
        description: 'Create or update a Sprout-owned Jira workflow comment.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: JiraWorkflowCommentInputSchema,
        output: JiraWorkflowCommentOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async upsertWorkflowComment(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = JiraWorkflowCommentInputSchema.parse(rawInput);
        const existing = await this.queries.findWorkflowComment(
            context,
            input.issueKey,
            input.marker,
        );
        const expectedText = input.text.includes(input.marker)
            ? input.text
            : `${input.marker}\n${input.text}`;
        if (existing?.text === expectedText) {
            return JiraWorkflowCommentOutputSchema.parse({
                ok: true,
                action: 'existing',
                commentId: existing.id,
                comment: existing,
            });
        }
        const result = await this.queries.upsertWorkflowComment(context, input);
        return JiraWorkflowCommentOutputSchema.parse({ok: true, ...result});
    }

    @Tool({
        name: 'upsert_jira_progress_block',
        description: 'Update the Sprout development progress block without changing authored Jira requirements.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['workflow'],
        input: JiraProgressBlockInputSchema,
        output: JiraProgressBlockOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async upsertProgressBlock(rawInput: unknown, context: SproutMutationToolContext) {
        const input = JiraProgressBlockInputSchema.parse(rawInput);
        const issue = await this.jira.getIssue(context, input.issueKey, {includeDescriptionDocument: true});
        const remoteLinks = await this.jira.getRemoteLinks(context, input.issueKey);
        const observed = normalizeJiraTask(issue, remoteLinks, input.issueKey);
        if (calculateCanonicalTaskHash(observed.task).digest !== input.sourceHash) {
            rejectKnownMutation('jira.source_changed', 'The Jira requirements changed before progress publication.');
        }
        const block = buildSproutProgressExpand(input.text, input.mergeRequestUrl);
        const blockIdentity = stableJsonText(JSON.parse(sproutExpandIdentity(block)));
        const spliced = spliceSproutProgressExpand(issue.descriptionDocument ?? issue.description, block);
        if (!spliced.ok) {
            rejectKnownMutation('jira.progress_block_conflict',
                `Jira issue ${input.issueKey} carries ${spliced.matches} progress blocks; refusing to choose one.`);
        }
        if (spliced.existing !== null && stableJsonText(JSON.parse(sproutExpandIdentity(spliced.existing))) === blockIdentity) {
            return JiraProgressBlockOutputSchema.parse({ok: true, action: 'existing', taskSnapshotHash: input.sourceHash});
        }
        if (adfJsonSize(spliced.doc) > JIRA_TEXT_FIELD_LIMIT) {
            rejectKnownMutation('jira.description_too_large', `The progress block would exceed Jira's description limit on ${input.issueKey}.`);
        }
        try {
            await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey})).issues.editIssue({
                issueIdOrKey: input.issueKey,
                fields: {description: spliced.doc},
            });
        } catch (error) {
            const status = readErrorStatus(error);
            if (status !== null && DETERMINISTIC_EDIT_REFUSALS.includes(status)) {
                rejectKnownMutation('jira.description_edit_refused',
                    `Jira refused the progress edit on ${input.issueKey} with HTTP ${status}.`, error);
            }
            throw error;
        }
        const confirmed = await this.jira.getIssue(context, input.issueKey, {includeDescriptionDocument: true});
        const blocks = recordArray(asRecord(confirmed.descriptionDocument).content).filter(isSproutProgressExpand);
        if (blocks.length !== 1 || stableJsonText(JSON.parse(sproutExpandIdentity(blocks[0]))) !== blockIdentity) {
            throw new Error('Jira progress block is not confirmed after mutation.');
        }
        const taskSnapshotHash = calculateCanonicalTaskHash(normalizeJiraTask(confirmed, remoteLinks, input.issueKey).task).digest;
        if (taskSnapshotHash !== input.sourceHash) throw new Error('Jira requirements changed during progress publication.');
        return JiraProgressBlockOutputSchema.parse({ok: true, action: spliced.existing === null ? 'created' : 'updated', taskSnapshotHash});
    }

    /**
     * Renders the plan and its approval decision, then writes the result into
     * the issue description as Sprout's own block, leaving everything a human
     * wrote exactly where it was.
     *
     * The rendering lives here rather than in the caller because the block is
     * the ticket's statement of the work: one renderer owns its wording, and no
     * workflow can hand Jira a document that did not pass through it.
     *
     * Jira offers no optimistic concurrency on an issue edit — no ETag, no
     * expected version — so the read and the write are as close together as
     * they can be, and the write only ever replaces Sprout's own node. Every
     * refusal before the PUT, and every deterministic 4xx from it, is reported
     * as a clean non-application: an outcome the workflow can act on beats an
     * ambiguity that costs a run.
     */
    @Tool({
        name: 'upsert_jira_description_block',
        description: 'Create or update the Sprout-owned Jira description block.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['workflow'],
        visibility: {allowedWorkflows: ['jira-plan-task']},
        input: JiraUpsertDescriptionBlockInputSchema,
        output: JiraUpsertDescriptionBlockOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async upsertDescriptionBlock(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ) {
        const input = JiraUpsertDescriptionBlockInputSchema.parse(rawInput);
        const issue = await this.jira.getIssue(context, input.issueKey, {
            includeDescriptionDocument: true,
        });
        const remoteLinks = await this.jira.getRemoteLinks(context, input.issueKey);
        const observed = normalizeJiraTask(issue, remoteLinks, input.issueKey);
        if (calculateCanonicalTaskHash(observed.task).digest !== input.sourceHash) {
            rejectKnownMutation('jira.source_changed', 'The Jira requirements changed before plan publication.');
        }
        if (calculateCanonicalTaskHash(input.task).digest !== input.plan.taskSnapshotHash.digest) {
            rejectKnownMutation('jira.plan_task_mismatch', 'The plan does not bind the normalized task.');
        }
        const block = buildSproutExpandNode(renderPlanBlocks(input.plan));
        const spliced = spliceSproutExpand(issue.descriptionDocument, block);
        if (!spliced.ok) {
            rejectKnownMutation(
                'jira.description_block_conflict',
                `Jira issue ${input.issueKey} carries ${spliced.matches} Sprout blocks;`
                + ' refusing to choose one.',
            );
        }
        // Compare only our own node: Jira normalises the document it stores, so
        // a whole-document comparison would never match and every run would
        // rewrite the description and notify its watchers.
        if (
            spliced.existing !== null
            && sproutExpandIdentity(spliced.existing) === sproutExpandIdentity(block)
        ) {
            // The block is already current, but the property may not be: it was
            // added after the block existed, and it carries a repository and
            // base ref the block never stated.
            return JiraUpsertDescriptionBlockOutputSchema.parse({
                ok: true,
                action: 'existing',
                storedPlan: await this.upsertStoredPlan(context, input),
            });
        }
        const size = adfJsonSize(spliced.doc);
        if (size > JIRA_TEXT_FIELD_LIMIT) {
            rejectKnownMutation(
                'jira.description_too_large',
                `The description of ${input.issueKey} would be ${size} characters of ADF,`
                + ` over the Jira limit of ${JIRA_TEXT_FIELD_LIMIT}.`,
            );
        }
        try {
            await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
                .issues.editIssue({
                    issueIdOrKey: input.issueKey,
                    fields: {description: spliced.doc},
                });
        } catch (error) {
            const status = readErrorStatus(error);
            if (status !== null && DETERMINISTIC_EDIT_REFUSALS.includes(status)) {
                rejectKnownMutation(
                    'jira.description_edit_refused',
                    `Jira refused the description edit on ${input.issueKey}`
                    + ` with HTTP ${status}.`,
                    error,
                );
            }
            throw error;
        }
        return JiraUpsertDescriptionBlockOutputSchema.parse({
            ok: true,
            action: spliced.existing === null ? 'created' : 'updated',
            storedPlan: await this.upsertStoredPlan(context, input),
        });
    }

    /**
     * Stores the plan as a machine-readable issue property beside the block.
     *
     * The block and the property answer different questions. The block is what
     * a person reads, prose and bounded; the property is what the next run
     * reuses, and it has to round-trip the exact plan value or reuse is a guess.
     * The property is written after the description so a refused edit never
     * leaves the issue claiming a plan its description does not show.
     */
    private async upsertStoredPlan(
        context: SproutMutationToolContext,
        input: JiraUpsertDescriptionBlockInput,
    ): Promise<'written' | 'unchanged' | 'skipped_too_large'> {
        const value = {
            version: 2,
            normalizationVersion: 1,
            task: input.task,
            sourceHash: input.sourceHash,
            repository: input.repository,
            baseRef: input.baseRef,
            plan: input.plan,
        };
        const serialized = stableJsonText(value);
        const propertyValue = encodeStoredPlan(serialized, JIRA_ISSUE_PROPERTY_LIMIT);
        if (propertyValue === null) {
            await this.jira.setIssueProperty(
                context,
                input.issueKey,
                JIRA_STORED_PLAN_PROPERTY,
                {version: 2, reusable: false, reason: 'skipped_too_large'},
                context.action.idempotencyKey,
            );
            return 'skipped_too_large';
        }
        const existing = await this.jira.getIssueProperty(
            context,
            input.issueKey,
            JIRA_STORED_PLAN_PROPERTY,
        );
        if (existing !== null && stableJsonText(existing) === stableJsonText(propertyValue)) return 'unchanged';
        await this.jira.setIssueProperty(
            context,
            input.issueKey,
            JIRA_STORED_PLAN_PROPERTY,
            propertyValue,
            context.action.idempotencyKey,
        );
        return 'written';
    }
}

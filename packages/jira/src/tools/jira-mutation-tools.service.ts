import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import type {
    Version3Models,
    Version3Parameters,
} from 'jira.js' with {"resolution-mode": "import"};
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
    type JsonRecord,
} from '../contracts/common';
import {
    AddCommentInputSchema,
    AddWorklogInputSchema,
    AssignIssueInputSchema,
    AttachmentInputSchema,
    CommentRefInputSchema,
    CreateIssueInputSchema,
    CreateRemoteLinkInputSchema,
    DeleteIssueInputSchema,
    DeleteRemoteLinkInputSchema,
    EditCommentInputSchema,
    EditIssueInputSchema,
    IssueKeyInputSchema,
    JiraCreateIssueOutputSchema,
    JiraCreateRemoteLinkOutputSchema,
    JiraEditCommentOutputSchema,
    JiraMutationMessageOutputSchema,
    LinkIssuesInputSchema,
    MoveToBacklogInputSchema,
    MoveToSprintInputSchema,
    TransitionIssueInputSchema,
    WatcherInputSchema,
    type CreateRemoteLinkInput,
    type DeleteRemoteLinkInput,
    type EditIssueInput,
    type JiraCreateIssueOutput,
    type JiraCreateRemoteLinkOutput,
    type JiraEditCommentOutput,
    type JiraMutationMessageOutput,
    type LinkIssuesInput,
} from '../contracts/operation.schemas';
import {
    asRecord,
    buildAdfDocument,
    escapeJql,
    extractAdfText,
    normalizedComparableUrl,
    normalizeComparableText,
    readNumber,
    readString,
    recordArray,
    sameText,
} from '../domain/jira-value.utils';
import {
    JiraClientService,
    trimTrailingSlash,
} from '../integrations/jira-client.service';
import {toJiraDocument} from '../integrations/jira-sdk-request';

const JIRA_INTEGRATION_IDS = ['jira'] as const;
const JIRA_MUTATION_TOOL_IDS = {
    transitionIssue: 'transition_jira_issue',
    createIssue: 'create_jira_issue',
    editIssue: 'edit_jira_issue',
    deleteIssue: 'delete_jira_issue',
    assignIssue: 'assign_jira_issue',
    addComment: 'add_jira_comment',
    editComment: 'edit_jira_comment',
    deleteComment: 'delete_jira_comment',
    linkIssues: 'link_jira_issues',
    addWorklog: 'add_worklog',
    deleteAttachment: 'delete_jira_attachment',
    createRemoteLink: 'create_jira_remote_link',
    deleteRemoteLink: 'delete_jira_remote_link',
    addWatcher: 'add_jira_watcher',
    removeWatcher: 'remove_jira_watcher',
    addVote: 'add_jira_vote',
    removeVote: 'remove_jira_vote',
    moveIssuesToSprint: 'move_jira_issues_to_sprint',
    moveIssuesToBacklog: 'move_jira_issues_to_backlog',
} as const;

const TOOL_IDEMPOTENCY_PROPERTY = 'sprout.tool-idempotency';
// Read-only compatibility for actions journaled before the Tool cutover.
// New writes must use only the Tool marker above.
const LEGACY_FUNCTION_IDEMPOTENCY_PROPERTY = 'sprout.function-idempotency';

function idempotencyLabel(idempotencyKey: string): string {
    return `sprout-idem-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 40)}`;
}

function toolIdempotencyDigest(operation: string, idempotencyKey: string): string {
    return createHash('sha256')
        .update(`${operation}\u0000${idempotencyKey}`)
        .digest('hex');
}

function toolEntityProperty(digest: string): Version3Models.EntityProperty {
    return {key: TOOL_IDEMPOTENCY_PROPERTY, value: {digest}};
}

function readToolPropertyDigest(value: unknown): string | null {
    for (const property of recordArray(asRecord(value).properties)) {
        const key = readString(property.key);
        if (
            key !== TOOL_IDEMPOTENCY_PROPERTY
            && key !== LEGACY_FUNCTION_IDEMPOTENCY_PROPERTY
        ) continue;
        return readString(property.value) ?? readString(asRecord(property.value).digest);
    }
    return null;
}

function rejectKnownMutation(code: string, message: string): never {
    throw new SproutWorkflowFailureError(message, {
        kind: 'assertion',
        code,
        retryable: false,
        sideEffectState: 'none',
    });
}

function alreadyAppliedMessage(operation: string): JiraMutationMessageOutput {
    return JiraMutationMessageOutputSchema.parse({
        ok: true,
        message: `Jira mutation "${operation}" was already applied.`,
    });
}

function readBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function sortedUniqueStrings(values: readonly string[]): string[] {
    return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function equalStringSets(left: readonly string[], right: readonly string[]): boolean {
    const normalizedLeft = sortedUniqueStrings(left);
    const normalizedRight = sortedUniqueStrings(right);
    return normalizedLeft.length === normalizedRight.length
        && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

@Injectable()
export class JiraMutationTools {
    public constructor(private readonly jira: JiraClientService) {}

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.transitionIssue,
        description: 'Transition a Jira issue to the requested status.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'critical',
        surfaces: ['agent', 'workflow'],
        input: TransitionIssueInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async transitionIssue(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'transition_jira_issue';
        const input = TransitionIssueInputSchema.parse(rawInput);
        const issue = await this.jira.getIssue(context, input.issueKey);
        if (sameText(issue.status ?? '', input.targetStatus)) {
            return alreadyAppliedMessage(operation);
        }

        const transitions = await this.jira.getTransitions(context, input.issueKey);
        const target = normalizeComparableText(input.targetStatus);
        const transition = transitions.find((candidate) =>
            [candidate.name, candidate.toStatus ?? '']
                .some((value) => normalizeComparableText(value) === target));
        if (!transition) {
            rejectKnownMutation(
                'jira.transition_not_available',
                `Transition to "${input.targetStatus}" was not found for ${input.issueKey}.`,
            );
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issues.doTransition({
                issueIdOrKey: input.issueKey,
                transition: {id: transition.id},
            });
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `${input.issueKey} transitioned to "${input.targetStatus}".`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.createIssue,
        description: 'Create a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: CreateIssueInputSchema,
        output: JiraCreateIssueOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async createIssue(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraCreateIssueOutput> {
        const input = CreateIssueInputSchema.parse(rawInput);
        const label = idempotencyLabel(context.action.idempotencyKey);
        const existing = await this.findIssueByIdempotencyLabel(context, input.project, label);
        if (existing) {
            return JiraCreateIssueOutputSchema.parse({
                ok: true,
                key: existing.key ?? null,
                id: existing.id ?? null,
                webUrl: existing.webUrl ?? null,
            });
        }

        const fields: Version3Parameters.CreateIssue['fields'] = {
            ...(input.additionalFields ?? {}),
            project: {key: input.project},
            summary: input.summary,
            issuetype: {name: input.issueType ?? 'Task'},
        };
        if (input.description !== undefined) {
            fields.description = toJiraDocument(buildAdfDocument(input.description));
        }
        if (input.assignee !== undefined) fields.assignee = {accountId: input.assignee};
        fields.labels = [...(input.labels ?? []), label];
        if (input.priority !== undefined) fields.priority = {name: input.priority};
        if (input.parentKey !== undefined) fields.parent = {key: input.parentKey};
        if (input.fixVersions !== undefined) {
            fields.fixVersions = input.fixVersions.map((name) => ({name}));
        }
        if (input.components !== undefined) {
            fields.components = input.components.map((name) => ({name}));
        }
        if (input.dueDate !== undefined) fields.duedate = input.dueDate;

        const created = asRecord(await (await this.jira.sdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        })).issues.createIssue({fields}));
        const {config} = this.jira.requireInvocation(context);
        const key = readString(created.key);
        return JiraCreateIssueOutputSchema.parse({
            ok: true,
            key,
            id: readString(created.id),
            webUrl: key
                ? `${trimTrailingSlash(config.url)}/browse/${encodeURIComponent(key)}`
                : null,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.editIssue,
        description: 'Edit Jira issue fields.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: EditIssueInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async editIssue(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'edit_jira_issue';
        const input = EditIssueInputSchema.parse(rawInput);
        const issue = await this.jira.getIssue(context, input.issueKey);
        const exactRead = Object.keys(input.additionalFields ?? {}).length === 0;
        if (exactRead && this.editIssueMatches(issue, input)) {
            return alreadyAppliedMessage(operation);
        }

        const fields = {...(input.additionalFields ?? {})};
        if (input.summary !== undefined) fields.summary = input.summary;
        if (input.description !== undefined) {
            fields.description = toJiraDocument(buildAdfDocument(input.description));
        }
        if (input.assignee !== undefined) {
            fields.assignee = input.assignee ? {accountId: input.assignee} : null;
        }
        if (input.labels !== undefined) fields.labels = input.labels;
        if (input.priority !== undefined) fields.priority = {name: input.priority};
        if (input.issueType !== undefined) fields.issuetype = {name: input.issueType};
        if (input.parentKey !== undefined) {
            fields.parent = input.parentKey ? {key: input.parentKey} : null;
        }
        if (input.fixVersions !== undefined) {
            fields.fixVersions = input.fixVersions.map((name) => ({name}));
        }
        if (input.components !== undefined) {
            fields.components = input.components.map((name) => ({name}));
        }
        if (input.dueDate !== undefined) fields.duedate = input.dueDate;

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issues.editIssue({issueIdOrKey: input.issueKey, fields});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `${input.issueKey} updated.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.deleteIssue,
        description: 'Delete a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'critical',
        surfaces: ['agent', 'workflow'],
        input: DeleteIssueInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async deleteIssue(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'delete_jira_issue';
        const input = DeleteIssueInputSchema.parse(rawInput);
        const exists = await this.issueExists(context, input.issueKey);
        if (!exists) return alreadyAppliedMessage(operation);

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issues.deleteIssue({
                issueIdOrKey: input.issueKey,
                deleteSubtasks: input.deleteSubtasks,
            });
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `${input.issueKey} deleted.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.assignIssue,
        description: 'Assign or unassign a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: AssignIssueInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async assignIssue(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'assign_jira_issue';
        const input = AssignIssueInputSchema.parse(rawInput);
        const issue = await this.jira.getIssue(context, input.issueKey);
        if (issue.assignee.accountId === input.accountId) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issues.assignIssue({issueIdOrKey: input.issueKey, accountId: input.accountId});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: input.accountId
                ? `${input.issueKey} assigned.`
                : `${input.issueKey} unassigned.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.addComment,
        description: 'Add a comment to a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: AddCommentInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async addComment(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'add_jira_comment';
        const input = AddCommentInputSchema.parse(rawInput);
        const digest = toolIdempotencyDigest(operation, context.action.idempotencyKey);
        const matches = this.findToolDigestMatches(
            await this.readCommentsWithToolProperties(context, input.issueKey),
            digest,
        );
        if (matches.length === 1 && this.jira.normalizeComment(matches[0]).text === input.text) {
            return alreadyAppliedMessage(operation);
        }
        if (matches.length !== 0) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                `Jira mutation "${operation}" found conflicting idempotency state.`,
            );
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueComments.addComment({
                issueIdOrKey: input.issueKey,
                comment: toJiraDocument(buildAdfDocument(input.text)),
                properties: [toolEntityProperty(digest)],
            });
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Comment added to ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.editComment,
        description: 'Edit a Jira issue comment.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: EditCommentInputSchema,
        output: JiraEditCommentOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async editComment(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraEditCommentOutput> {
        const operation = 'edit_jira_comment';
        const input = EditCommentInputSchema.parse(rawInput);
        const current = await this.readComment(context, input.issueKey, input.commentId);
        if (current?.text === input.text) {
            return JiraEditCommentOutputSchema.parse({ok: true, comment: current});
        }
        if (!current) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                `Jira comment ${input.commentId} does not exist on ${input.issueKey}.`,
            );
        }

        const comment = asRecord(await (await this.jira.sdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        })).issueComments.updateComment({
            issueIdOrKey: input.issueKey,
            id: input.commentId,
            body: toJiraDocument(buildAdfDocument(input.text)),
        }));
        return JiraEditCommentOutputSchema.parse({
            ok: true,
            comment: this.jira.normalizeComment(comment),
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.deleteComment,
        description: 'Delete a Jira issue comment.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'critical',
        surfaces: ['agent', 'workflow'],
        input: CommentRefInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async deleteComment(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'delete_jira_comment';
        const input = CommentRefInputSchema.parse(rawInput);
        const exists = await this.readComment(context, input.issueKey, input.commentId) !== null;
        if (!exists) return alreadyAppliedMessage(operation);

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueComments.deleteComment({issueIdOrKey: input.issueKey, id: input.commentId});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Comment ${input.commentId} deleted from ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.linkIssues,
        description: 'Create a directional link between Jira issues.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: LinkIssuesInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async linkIssues(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'link_jira_issues';
        const input = LinkIssuesInputSchema.parse(rawInput);
        if (input.inwardIssue === input.outwardIssue) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                'A Jira issue cannot be linked to itself.',
            );
        }

        const issue = await this.jira.getIssue(context, input.inwardIssue);
        if (this.directionalIssueLinkExists(issue, input)) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueLinks.linkIssues({
                type: {name: input.linkType},
                inwardIssue: {key: input.inwardIssue},
                outwardIssue: {key: input.outwardIssue},
            });
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Linked ${input.inwardIssue} → ${input.outwardIssue} (${input.linkType}).`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.addWorklog,
        description: 'Add a Jira worklog.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: AddWorklogInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async addWorklog(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'add_worklog';
        const input = AddWorklogInputSchema.parse(rawInput);
        const digest = toolIdempotencyDigest(operation, context.action.idempotencyKey);
        const matches = this.findToolDigestMatches(
            await this.readWorklogsWithToolProperties(context, input.issueKey),
            digest,
        );
        const exactMatch = matches.length === 1
            && readString(matches[0]?.timeSpent) === input.timeSpent
            && extractAdfText(matches[0]?.comment) === (input.comment ?? '');
        if (exactMatch) return alreadyAppliedMessage(operation);
        if (matches.length !== 0) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                `Jira mutation "${operation}" found conflicting idempotency state.`,
            );
        }

        const request: Version3Parameters.AddWorklog = {
            issueIdOrKey: input.issueKey,
            timeSpent: input.timeSpent,
            ...(input.comment
                ? {comment: toJiraDocument(buildAdfDocument(input.comment))}
                : {}),
            properties: [toolEntityProperty(digest)],
        };
        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueWorklogs.addWorklog(request);
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Logged ${input.timeSpent} on ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.deleteAttachment,
        description: 'Delete a Jira attachment.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'critical',
        surfaces: ['agent', 'workflow'],
        input: AttachmentInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async deleteAttachment(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'delete_jira_attachment';
        const input = AttachmentInputSchema.parse(rawInput);
        const exists = await this.attachmentExists(context, input.attachmentId);
        if (!exists) return alreadyAppliedMessage(operation);

        const request: Version3Parameters.RemoveAttachment = {id: input.attachmentId};
        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueAttachments.removeAttachment(request);
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Attachment ${input.attachmentId} deleted.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.createRemoteLink,
        description: 'Create or replace a Jira remote link.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: CreateRemoteLinkInputSchema,
        output: JiraCreateRemoteLinkOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async createRemoteLink(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraCreateRemoteLinkOutput> {
        const operation = 'create_jira_remote_link';
        const input = CreateRemoteLinkInputSchema.parse(rawInput);
        const digest = toolIdempotencyDigest(operation, context.action.idempotencyKey);
        const candidateGlobalIds = this.remoteLinkGlobalIdCandidates(input, digest);
        const links = await Promise.all(candidateGlobalIds.map((globalId) =>
            this.jira.getRemoteLinks(context, input.issueKey, globalId)));
        const matches = links.flat().filter((link) =>
            candidateGlobalIds.includes(readString(link.globalId) ?? ''));
        const effectiveGlobalId = candidateGlobalIds[0] ?? '';
        const exactMatch = matches.length === 1
            && this.remoteLinkFingerprintMatches(
                matches[0] ?? {},
                input,
                readString(matches[0]?.globalId) ?? effectiveGlobalId,
            );
        if (exactMatch) {
            return this.createRemoteLinkResult(matches[0] ?? {}, input, effectiveGlobalId);
        }
        if (matches.length > 1) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                `Jira mutation "${operation}" found multiple links with the same globalId.`,
            );
        }

        const body = {
            object: {
                url: input.url,
                title: input.title,
                ...(input.summary ? {summary: input.summary} : {}),
            },
            ...(input.relationship ? {relationship: input.relationship} : {}),
            globalId: effectiveGlobalId,
            ...(input.applicationName || input.applicationType
                ? {
                    application: {
                        ...(input.applicationName ? {name: input.applicationName} : {}),
                        ...(input.applicationType ? {type: input.applicationType} : {}),
                    },
                }
                : {}),
        };
        const remoteLink = asRecord(await (await this.jira.sdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        })).issueRemoteLinks.createOrUpdateRemoteIssueLink({
            issueIdOrKey: input.issueKey,
            ...body,
        }));
        return this.createRemoteLinkResult(remoteLink, input, effectiveGlobalId);
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.deleteRemoteLink,
        description: 'Delete a Jira remote link.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: DeleteRemoteLinkInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async deleteRemoteLink(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'delete_jira_remote_link';
        const input = DeleteRemoteLinkInputSchema.parse(rawInput);
        const matches = (await this.jira.getRemoteLinks(context, input.issueKey, input.globalId))
            .filter((link) => this.remoteLinkMatchesDeleteTarget(link, input));
        if (matches.length === 0) return alreadyAppliedMessage(operation);
        if (matches.length > 1) {
            rejectKnownMutation(
                `jira.${operation}.precondition_failed`,
                `Jira mutation "${operation}" matched multiple remote links.`,
            );
        }

        const remoteLinks = (await this.jira.sdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        })).issueRemoteLinks;
        if (input.linkId !== undefined) {
            await remoteLinks.deleteRemoteIssueLinkById({
                issueIdOrKey: input.issueKey,
                linkId: String(input.linkId),
            });
        } else {
            await remoteLinks.deleteRemoteIssueLinkByGlobalId({
                issueIdOrKey: input.issueKey,
                globalId: input.globalId ?? '',
            });
        }
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Remote link deleted from ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.addWatcher,
        description: 'Add a watcher to a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: WatcherInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async addWatcher(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'add_jira_watcher';
        const input = WatcherInputSchema.parse(rawInput);
        const accountId = await this.resolveWatcherAccountId(context, input.accountId);
        if (await this.readWatcherMembership(context, input.issueKey, accountId)) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueWatchers.addWatcher({issueIdOrKey: input.issueKey, accountId});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: input.accountId
                ? `${input.accountId} added as watcher.`
                : 'Current user added as watcher.',
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.removeWatcher,
        description: 'Remove a watcher from a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: WatcherInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async removeWatcher(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'remove_jira_watcher';
        const input = WatcherInputSchema.parse(rawInput);
        const accountId = await this.resolveWatcherAccountId(context, input.accountId);
        if (!await this.readWatcherMembership(context, input.issueKey, accountId)) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueWatchers.removeWatcher({issueIdOrKey: input.issueKey, accountId});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: input.accountId
                ? `${input.accountId} removed from watchers.`
                : 'Current user removed from watchers.',
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.addVote,
        description: 'Vote for a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async addVote(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'add_jira_vote';
        const input = IssueKeyInputSchema.parse(rawInput);
        if (await this.readCurrentVote(context, input.issueKey)) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueVotes.addVote({issueIdOrKey: input.issueKey});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Voted for ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.removeVote,
        description: 'Remove the current user vote from a Jira issue.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async removeVote(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'remove_jira_vote';
        const input = IssueKeyInputSchema.parse(rawInput);
        if (!await this.readCurrentVote(context, input.issueKey)) {
            return alreadyAppliedMessage(operation);
        }

        await (await this.jira.sdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .issueVotes.removeVote({issueIdOrKey: input.issueKey});
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `Vote removed from ${input.issueKey}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.moveIssuesToSprint,
        description: 'Move Jira issues into a sprint.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: MoveToSprintInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async moveIssuesToSprint(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'move_jira_issues_to_sprint';
        const input = MoveToSprintInputSchema.parse(rawInput);
        const presentIssueKeys = await this.readAgileIssueKeys(
            context,
            {kind: 'sprint', id: input.sprintId},
            input.issueKeys,
        );
        const allPresent = input.issueKeys.every((key) => presentIssueKeys.includes(key));
        const rankRequested = input.rankBeforeIssue !== undefined
            || input.rankAfterIssue !== undefined;
        if (allPresent && !rankRequested) return alreadyAppliedMessage(operation);

        await (await this.jira.agileSdk(context, {idempotencyKey: context.action.idempotencyKey}))
            .sprint.moveIssuesToSprintAndRank({
                sprintId: input.sprintId,
                issues: input.issueKeys,
                ...(input.rankBeforeIssue ? {rankBeforeIssue: input.rankBeforeIssue} : {}),
                ...(input.rankAfterIssue ? {rankAfterIssue: input.rankAfterIssue} : {}),
            });
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `${input.issueKeys.length} issue(s) moved to sprint ${input.sprintId}.`,
        });
    }

    @Tool({
        name: JIRA_MUTATION_TOOL_IDS.moveIssuesToBacklog,
        description: 'Move Jira issues into a backlog.',
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent', 'workflow'],
        input: MoveToBacklogInputSchema,
        output: JiraMutationMessageOutputSchema,
        integrationIds: JIRA_INTEGRATION_IDS,
    })
    public async moveIssuesToBacklog(
        rawInput: unknown,
        context: SproutMutationToolContext,
    ): Promise<JiraMutationMessageOutput> {
        const operation = 'move_jira_issues_to_backlog';
        const input = MoveToBacklogInputSchema.parse(rawInput);
        if (input.boardId !== undefined) {
            const presentIssueKeys = await this.readAgileIssueKeys(
                context,
                {kind: 'backlog', id: input.boardId},
                input.issueKeys,
            );
            if (input.issueKeys.every((key) => presentIssueKeys.includes(key))) {
                return alreadyAppliedMessage(operation);
            }
        }

        const agile = await this.jira.agileSdk(context, {
            idempotencyKey: context.action.idempotencyKey,
        });
        if (input.boardId !== undefined) {
            await agile.backlog.moveIssuesToBacklogForBoard({
                boardId: input.boardId,
                issues: input.issueKeys,
            });
        } else {
            await agile.backlog.moveIssuesToBacklog({issues: input.issueKeys});
        }
        return JiraMutationMessageOutputSchema.parse({
            ok: true,
            message: `${input.issueKeys.length} issue(s) moved to backlog.`,
        });
    }

    private async issueExists(context: JiraInvocationContext, issueKey: string): Promise<boolean> {
        try {
            await (await this.jira.sdk(context)).issues.getIssue({issueIdOrKey: issueKey});
            return true;
        } catch (error) {
            if (readErrorStatus(error) === 404) return false;
            throw error;
        }
    }

    private async attachmentExists(
        context: JiraInvocationContext,
        attachmentId: string,
    ): Promise<boolean> {
        try {
            await (await this.jira.sdk(context)).issueAttachments.getAttachment({
                id: attachmentId,
            });
            return true;
        } catch (error) {
            if (readErrorStatus(error) === 404) return false;
            throw error;
        }
    }

    private async readComment(
        context: JiraInvocationContext,
        issueKey: string,
        commentId: string,
    ): Promise<JiraIssueComment | null> {
        try {
            const payload = await (await this.jira.sdk(context)).issueComments.getComment({
                issueIdOrKey: issueKey,
                id: commentId,
                expand: 'properties',
            });
            return this.jira.normalizeComment(payload);
        } catch (error) {
            if (readErrorStatus(error) === 404) return null;
            throw error;
        }
    }

    private async readCommentsWithToolProperties(
        context: JiraInvocationContext,
        issueKey: string,
    ): Promise<JsonRecord[]> {
        const payload = asRecord(await (await this.jira.sdk(context)).issueComments.getComments({
            issueIdOrKey: issueKey,
            maxResults: 100,
            orderBy: '-created',
            expand: 'properties',
        }));
        return recordArray(payload.comments);
    }

    private async readWorklogsWithToolProperties(
        context: JiraInvocationContext,
        issueKey: string,
    ): Promise<JsonRecord[]> {
        const payload = asRecord(await (await this.jira.sdk(context)).issueWorklogs
            .getIssueWorklog({
                issueIdOrKey: issueKey,
                maxResults: 5000,
                expand: 'properties',
            }));
        return recordArray(payload.worklogs);
    }

    private findToolDigestMatches(items: readonly JsonRecord[], digest: string): JsonRecord[] {
        return items.filter((item) => readToolPropertyDigest(item) === digest);
    }

    private async resolveWatcherAccountId(
        context: JiraInvocationContext,
        requestedAccountId: string | undefined,
    ): Promise<string> {
        if (requestedAccountId) return requestedAccountId;
        const currentUser = asRecord(await (await this.jira.sdk(context)).myself.getCurrentUser());
        const accountId = readString(currentUser.accountId);
        if (!accountId) {
            rejectKnownMutation(
                'jira.watcher_account_id_missing',
                'Jira current user does not expose an accountId.',
            );
        }
        return accountId;
    }

    private async readWatcherMembership(
        context: JiraInvocationContext,
        issueKey: string,
        accountId: string,
    ): Promise<boolean> {
        const payload = asRecord(await (await this.jira.sdk(context)).issueWatchers
            .getIssueWatchers({issueIdOrKey: issueKey}));
        return recordArray(payload.watchers)
            .some((watcher) => readString(watcher.accountId) === accountId);
    }

    private async readCurrentVote(
        context: JiraInvocationContext,
        issueKey: string,
    ): Promise<boolean> {
        const payload = asRecord(await (await this.jira.sdk(context)).issueVotes
            .getVotes({issueIdOrKey: issueKey}));
        return readBoolean(payload.hasVoted) ?? false;
    }

    private async readAgileIssueKeys(
        context: JiraInvocationContext,
        source: Readonly<{kind: 'sprint' | 'backlog'; id: number}>,
        issueKeys: readonly string[],
    ): Promise<string[]> {
        const parameters = {
            jql: `key in (${issueKeys
                .map((issueKey) => `"${escapeJql(issueKey)}"`)
                .join(', ')})`,
            maxResults: 50,
            fields: ['key'],
        };
        const agile = await this.jira.agileSdk(context);
        const payload = asRecord(source.kind === 'sprint'
            ? await agile.sprint.getIssuesForSprint({...parameters, sprintId: source.id})
            : await agile.board.getIssuesForBacklog({...parameters, boardId: source.id}));
        return sortedUniqueStrings(
            recordArray(payload.issues)
                .map((issue) => readString(issue.key))
                .filter((key): key is string => key !== null),
        );
    }

    private remoteLinkFingerprint(link: JsonRecord): JsonRecord {
        const object = asRecord(link.object);
        const application = asRecord(link.application);
        return {
            id: readNumber(link.id),
            globalId: readString(link.globalId),
            url: normalizedComparableUrl(readString(object.url) ?? ''),
            title: readString(object.title) ?? '',
            summary: readString(object.summary) ?? '',
            relationship: readString(link.relationship) ?? '',
            applicationName: readString(application.name) ?? '',
            applicationType: readString(application.type) ?? '',
        };
    }

    private remoteLinkFingerprintMatches(
        link: JsonRecord,
        input: CreateRemoteLinkInput,
        effectiveGlobalId: string,
    ): boolean {
        const fingerprint = this.remoteLinkFingerprint(link);
        return fingerprint.globalId === effectiveGlobalId
            && fingerprint.url === normalizedComparableUrl(input.url)
            && fingerprint.title === input.title
            && fingerprint.summary === (input.summary ?? '')
            && fingerprint.relationship === (input.relationship ?? '')
            && fingerprint.applicationName === (input.applicationName ?? '')
            && fingerprint.applicationType === (input.applicationType ?? '');
    }

    private createRemoteLinkResult(
        link: JsonRecord,
        input: CreateRemoteLinkInput,
        effectiveGlobalId: string,
    ): JiraCreateRemoteLinkOutput {
        const object = asRecord(link.object);
        const application = asRecord(link.application);
        return JiraCreateRemoteLinkOutputSchema.parse({
            ok: true,
            remoteLink: {
                id: readNumber(link.id),
                globalId: readString(link.globalId) ?? effectiveGlobalId,
                url: readString(object.url) ?? input.url,
                title: readString(object.title) ?? input.title,
                summary: readString(object.summary) ?? input.summary ?? null,
                relationship: readString(link.relationship) ?? input.relationship ?? null,
                applicationName: readString(application.name) ?? input.applicationName ?? null,
                applicationType: readString(application.type) ?? input.applicationType ?? null,
            },
        });
    }

    private remoteLinkGlobalIdCandidates(
        input: CreateRemoteLinkInput,
        digest: string,
    ): string[] {
        if (input.globalId !== undefined) return [input.globalId];
        return [`sprout-tool:${digest}`, `sprout-function:${digest}`];
    }

    private remoteLinkMatchesDeleteTarget(
        link: JsonRecord,
        input: DeleteRemoteLinkInput,
    ): boolean {
        return input.linkId !== undefined
            ? readNumber(link.id) === input.linkId
            : readString(link.globalId) === input.globalId;
    }

    private directionalIssueLinkExists(issue: JiraIssueSummary, input: LinkIssuesInput): boolean {
        return issue.issuelinks.some((link) => {
            const type = asRecord(link.type);
            return readString(asRecord(link.outwardIssue).key) === input.outwardIssue
                && [readString(type.name), readString(type.inward), readString(type.outward)]
                    .some((name) => name !== null && sameText(name, input.linkType));
        });
    }

    private editIssueMatches(issue: JiraIssueSummary, input: EditIssueInput): boolean {
        if (Object.keys(input.additionalFields ?? {}).length > 0) return false;
        if (input.summary !== undefined && readString(issue.summary) !== input.summary) return false;
        if (input.description !== undefined && issue.description !== input.description) return false;
        if (input.assignee !== undefined && issue.assignee.accountId !== input.assignee) return false;
        if (input.labels !== undefined && !equalStringSets(issue.labels, input.labels)) return false;
        if (input.priority !== undefined && !sameText(issue.priority ?? '', input.priority)) return false;
        if (input.issueType !== undefined && !sameText(issue.issuetype ?? '', input.issueType)) {
            return false;
        }
        if (input.parentKey !== undefined && issue.parent?.key !== input.parentKey) return false;
        if (input.fixVersions !== undefined && !equalStringSets(issue.fixVersions, input.fixVersions)) {
            return false;
        }
        if (input.components !== undefined && !equalStringSets(issue.components, input.components)) {
            return false;
        }
        if (input.dueDate !== undefined && readString(issue.duedate) !== input.dueDate) return false;
        return true;
    }

    private async findIssueByIdempotencyLabel(
        context: JiraInvocationContext,
        project: string,
        label: string,
    ): Promise<JiraIssueSummary | null> {
        const issues = await this.jira.search(
            context,
            `project = "${escapeJql(project)}" AND labels = "${escapeJql(label)}" ORDER BY created DESC`,
            2,
        );
        if (issues.length > 1) {
            rejectKnownMutation(
                'jira.issue_idempotency_conflict',
                `Jira idempotency label "${label}" matched multiple issues.`,
            );
        }
        return issues[0] ?? null;
    }
}

export {
    JIRA_MUTATION_TOOL_IDS,
};

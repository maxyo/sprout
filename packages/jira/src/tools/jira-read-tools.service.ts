import {Injectable} from '@nestjs/common';
import {Tool, type SproutToolContext} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {
    EmptyInputSchema,
    GenericRecordOutputSchema,
    JsonRecordSchema,
    readErrorStatus,
} from '../contracts/common';
import {
    asRecord,
    escapeJql,
    normalizeComparableText,
    readString,
    recordArray,
} from '../domain/jira-value.utils';
import {
    AttachmentInputSchema,
    BoardInputSchema,
    CommentRefInputSchema,
    GetChangelogInputSchema,
    GetCreateFieldsInputSchema,
    GetEditMetadataInputSchema,
    GetIssueInputSchema,
    IssueKeyInputSchema,
    JqlSearchInputSchema,
    ListBoardsInputSchema,
    ListFieldsInputSchema,
    ListRemoteLinksInputSchema,
    ListSprintIssuesInputSchema,
    ListSprintsInputSchema,
    OptionalProjectKeyInputSchema,
    ProjectKeyInputSchema,
    SearchIssuesInputSchema,
    SearchUsersInputSchema,
    wrappedArrayOutput,
} from '../contracts/operation.schemas';
import {JiraClientService} from '../integrations/jira-client.service';

@Injectable()
export class JiraToolGroup {
    public constructor(private readonly jira: JiraClientService) {}

    @Tool({
        name: 'search_jira_issues',
        description: 'Jira operation search_jira_issues.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SearchIssuesInputSchema,
        output: wrappedArrayOutput('issues'),
    })
    public async searchJiraIssues(
        input: z.infer<typeof SearchIssuesInputSchema>,
        context: SproutToolContext,
    ) {
        const jqlParts = [`text ~ "${escapeJql(input.query)}"`];
        if (input.project) jqlParts.push(`project = "${escapeJql(input.project)}"`);
        if (input.status) jqlParts.push(`status = "${escapeJql(input.status)}"`);
        if (input.assignee) jqlParts.push(`assignee = "${escapeJql(input.assignee)}"`);
        if (input.type) jqlParts.push(`issuetype = "${escapeJql(input.type)}"`);
        return {
            issues: await this.jira.search(
                context,
                `${jqlParts.join(' AND ')} ORDER BY updated DESC`,
                input.maxResults ?? 20,
            ),
        };
    }

    @Tool({
        name: 'get_jira_issue',
        description: 'Jira operation get_jira_issue.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetIssueInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async getJiraIssue(
        input: z.infer<typeof GetIssueInputSchema>,
        context: SproutToolContext,
    ) {
        const issue = await this.jira.getIssue(context, input.issueKey);
        if (input.includeComments !== false) {
            issue.comments = (await this.jira.getComments(context, input.issueKey))
                .map((item) => this.jira.normalizeComment(item));
        }
        return issue;
    }

    @Tool({
        name: 'jql_search',
        description: 'Jira operation jql_search.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: JqlSearchInputSchema,
        output: wrappedArrayOutput('issues'),
    })
    public async jqlSearch(
        input: z.infer<typeof JqlSearchInputSchema>,
        context: SproutToolContext,
    ) {
        return {issues: await this.jira.search(context, input.jql, input.maxResults ?? 20)};
    }

    @Tool({
        name: 'list_jira_issue_types',
        description: 'Jira operation list_jira_issue_types.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: OptionalProjectKeyInputSchema,
        output: wrappedArrayOutput('issueTypes'),
    })
    public async listJiraIssueTypes(
        input: z.infer<typeof OptionalProjectKeyInputSchema>,
        context: SproutToolContext,
    ) {
        const sdk = await this.jira.sdk(context);
        if (!input.projectKey) {
            const payload = await sdk.issueTypes.getIssueAllTypes();
            return {issueTypes: recordArray(payload)};
        }
        const payload = asRecord(await sdk.issues.getCreateIssueMetaIssueTypes({
            projectIdOrKey: input.projectKey,
            maxResults: 100,
        }));
        return {issueTypes: recordArray(payload.values ?? payload.issueTypes)};
    }

    @Tool({
        name: 'get_jira_create_fields',
        description: 'Jira operation get_jira_create_fields.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetCreateFieldsInputSchema,
        output: wrappedArrayOutput('fields'),
    })
    public async getJiraCreateFields(
        input: z.infer<typeof GetCreateFieldsInputSchema>,
        context: SproutToolContext,
    ) {
        const payload = asRecord(await (await this.jira.sdk(context))
            .issues.getCreateIssueMetaIssueTypeId({
                projectIdOrKey: input.projectKey,
                issueTypeId: input.issueTypeId,
                maxResults: 100,
            }));
        return {fields: recordArray(payload.values ?? payload.fields)};
    }

    @Tool({
        name: 'get_jira_edit_metadata',
        description: 'Jira operation get_jira_edit_metadata.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetEditMetadataInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async getJiraEditMetadata(
        input: z.infer<typeof GetEditMetadataInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            fields: asRecord(await (await this.jira.sdk(context)).issues.getEditIssueMeta({
                issueIdOrKey: input.issueKey,
            })).fields ?? {},
        };
    }

    @Tool({
        name: 'list_jira_fields',
        description: 'Jira operation list_jira_fields.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListFieldsInputSchema,
        output: wrappedArrayOutput('fields'),
    })
    public async listJiraFields(
        input: z.infer<typeof ListFieldsInputSchema>,
        context: SproutToolContext,
    ) {
        const payload = asRecord(await (await this.jira.sdk(context))
            .issueFields.getFieldsPaginated({
                query: input.query,
                type: input.customOnly ? ['custom'] : undefined,
                maxResults: 100,
            }));
        return {fields: recordArray(payload.values)};
    }

    @Tool({
        name: 'list_jira_priorities',
        description: 'Jira operation list_jira_priorities.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: wrappedArrayOutput('priorities'),
    })
    public async listJiraPriorities(
        _input: z.infer<typeof EmptyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            priorities: recordArray(
                await (await this.jira.sdk(context)).issuePriorities.getPriorities(),
            ),
        };
    }

    @Tool({
        name: 'list_jira_link_types',
        description: 'Jira operation list_jira_link_types.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: wrappedArrayOutput('linkTypes'),
    })
    public async listJiraLinkTypes(
        _input: z.infer<typeof EmptyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            linkTypes: recordArray(asRecord(
                await (await this.jira.sdk(context)).issueLinkTypes.getIssueLinkTypes(),
            ).issueLinkTypes),
        };
    }

    @Tool({
        name: 'get_jira_changelog',
        description: 'Jira operation get_jira_changelog.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: GetChangelogInputSchema,
        output: wrappedArrayOutput('changelog'),
    })
    public async getJiraChangelog(
        input: z.infer<typeof GetChangelogInputSchema>,
        context: SproutToolContext,
    ) {
        const payload = asRecord(await (await this.jira.sdk(context)).issues.getChangeLogs({
            issueIdOrKey: input.issueKey,
            maxResults: 100,
        }));
        const fields = input.fields
            ? new Set(input.fields.map(normalizeComparableText))
            : null;
        const changelog = recordArray(payload.values).map((history) => ({
            ...history,
            items: fields
                ? recordArray(history.items).filter((item) =>
                    fields.has(normalizeComparableText(readString(item.field) ?? '')))
                : recordArray(history.items),
        }));
        return {changelog};
    }

    @Tool({
        name: 'get_jira_transitions',
        description: 'Jira operation get_jira_transitions.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: wrappedArrayOutput('transitions'),
    })
    public async getJiraTransitions(
        input: z.infer<typeof IssueKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return {transitions: await this.jira.getTransitions(context, input.issueKey)};
    }

    @Tool({
        name: 'get_jira_comment',
        description: 'Jira operation get_jira_comment.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: CommentRefInputSchema,
        output: z.object({comment: JsonRecordSchema}).strict(),
    })
    public async getJiraComment(
        input: z.infer<typeof CommentRefInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            comment: this.jira.normalizeComment(
                await (await this.jira.sdk(context)).issueComments.getComment({
                    issueIdOrKey: input.issueKey,
                    id: input.commentId,
                }),
            ),
        };
    }

    @Tool({
        name: 'list_worklogs',
        description: 'Jira operation list_worklogs.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: wrappedArrayOutput('worklogs'),
    })
    public async listWorklogs(
        input: z.infer<typeof IssueKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            worklogs: recordArray(asRecord(
                await (await this.jira.sdk(context)).issueWorklogs.getIssueWorklog({
                    issueIdOrKey: input.issueKey,
                    maxResults: 100,
                }),
            ).worklogs),
        };
    }

    @Tool({
        name: 'get_jira_attachment',
        description: 'Jira operation get_jira_attachment.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: AttachmentInputSchema,
        output: z.object({attachment: JsonRecordSchema}).strict(),
    })
    public async getJiraAttachment(
        input: z.infer<typeof AttachmentInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            attachment: asRecord(
                await (await this.jira.sdk(context)).issueAttachments.getAttachment({
                    id: input.attachmentId,
                }),
            ),
        };
    }

    @Tool({
        name: 'list_jira_remote_links',
        description: 'Jira operation list_jira_remote_links.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListRemoteLinksInputSchema,
        output: z.object({
            remoteLinks: z.array(JsonRecordSchema),
            warning: z.string().optional(),
        }).strict(),
    })
    public async listJiraRemoteLinks(
        input: z.infer<typeof ListRemoteLinksInputSchema>,
        context: SproutToolContext,
    ) {
        const globalId = input.globalId?.trim();
        if (input.globalId !== undefined && !globalId) {
            return {remoteLinks: [], warning: 'no_remote_links'};
        }
        try {
            return {
                remoteLinks: recordArray(
                    await (await this.jira.sdk(context)).issueRemoteLinks.getRemoteIssueLinks({
                        issueIdOrKey: input.issueKey,
                        ...(globalId === undefined ? {} : {globalId}),
                    }),
                ),
            };
        } catch (error) {
            if (readErrorStatus(error) === 404) {
                return {remoteLinks: [], warning: 'no_remote_links'};
            }
            throw error;
        }
    }

    @Tool({
        name: 'list_jira_watchers',
        description: 'Jira operation list_jira_watchers.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async listJiraWatchers(
        input: z.infer<typeof IssueKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return asRecord(await (await this.jira.sdk(context)).issueWatchers.getIssueWatchers({
            issueIdOrKey: input.issueKey,
        }));
    }

    @Tool({
        name: 'get_jira_votes',
        description: 'Jira operation get_jira_votes.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: IssueKeyInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async getJiraVotes(
        input: z.infer<typeof IssueKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return asRecord(await (await this.jira.sdk(context)).issueVotes.getVotes({
            issueIdOrKey: input.issueKey,
        }));
    }

    @Tool({
        name: 'list_jira_boards',
        description: 'Jira operation list_jira_boards.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListBoardsInputSchema,
        output: wrappedArrayOutput('boards'),
    })
    public async listJiraBoards(
        input: z.infer<typeof ListBoardsInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            boards: recordArray(asRecord(await (await this.jira.agileSdk(context))
                .board.getAllBoards({
                    projectKeyOrId: input.projectKeyOrId,
                    type: input.type,
                    name: input.name,
                    maxResults: input.maxResults ?? 20,
                })).values),
        };
    }

    @Tool({
        name: 'get_jira_board',
        description: 'Jira operation get_jira_board.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: BoardInputSchema,
        output: z.object({board: JsonRecordSchema}).strict(),
    })
    public async getJiraBoard(
        input: z.infer<typeof BoardInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            board: asRecord(await (await this.jira.agileSdk(context)).board.getBoard({
                boardId: input.boardId,
            })),
        };
    }

    @Tool({
        name: 'list_jira_sprints',
        description: 'Jira operation list_jira_sprints.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListSprintsInputSchema,
        output: wrappedArrayOutput('sprints'),
    })
    public async listJiraSprints(
        input: z.infer<typeof ListSprintsInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            sprints: recordArray(asRecord(await (await this.jira.agileSdk(context))
                .board.getAllSprints({
                    boardId: input.boardId,
                    state: input.state?.join(','),
                    maxResults: input.maxResults ?? 20,
                })).values),
        };
    }

    @Tool({
        name: 'list_jira_sprint_issues',
        description: 'Jira operation list_jira_sprint_issues.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListSprintIssuesInputSchema,
        output: wrappedArrayOutput('issues'),
    })
    public async listJiraSprintIssues(
        input: z.infer<typeof ListSprintIssuesInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            issues: recordArray(asRecord(await (await this.jira.agileSdk(context))
                .sprint.getIssuesForSprint({
                    sprintId: input.sprintId,
                    jql: input.jql,
                    maxResults: input.maxResults ?? 20,
                })).issues),
        };
    }

    @Tool({
        name: 'get_jira_project',
        description: 'Jira operation get_jira_project.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ProjectKeyInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async getJiraProject(
        input: z.infer<typeof ProjectKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return asRecord(await (await this.jira.sdk(context)).projects.getProject({
            projectIdOrKey: input.projectKey,
        }));
    }

    @Tool({
        name: 'list_jira_projects',
        description: 'Jira operation list_jira_projects.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: wrappedArrayOutput('projects'),
    })
    public async listJiraProjects(
        _input: z.infer<typeof EmptyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            projects: recordArray(asRecord(
                await (await this.jira.sdk(context)).projects.searchProjects({maxResults: 100}),
            ).values),
        };
    }

    @Tool({
        name: 'search_jira_users',
        description: 'Jira operation search_jira_users.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SearchUsersInputSchema,
        output: wrappedArrayOutput('users'),
    })
    public async searchJiraUsers(
        input: z.infer<typeof SearchUsersInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            users: recordArray(await (await this.jira.sdk(context)).userSearch.findUsers({
                query: input.query,
                maxResults: 100,
            })),
        };
    }

    @Tool({
        name: 'get_current_jira_user',
        description: 'Jira operation get_current_jira_user.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: GenericRecordOutputSchema,
    })
    public async getCurrentJiraUser(
        _input: z.infer<typeof EmptyInputSchema>,
        context: SproutToolContext,
    ) {
        return asRecord(await (await this.jira.sdk(context)).myself.getCurrentUser());
    }

    @Tool({
        name: 'list_project_components',
        description: 'Jira operation list_project_components.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ProjectKeyInputSchema,
        output: wrappedArrayOutput('components'),
    })
    public async listProjectComponents(
        input: z.infer<typeof ProjectKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            components: recordArray(
                await (await this.jira.sdk(context)).projectComponents.getProjectComponents({
                    projectIdOrKey: input.projectKey,
                }),
            ),
        };
    }

    @Tool({
        name: 'list_project_versions',
        description: 'Jira operation list_project_versions.',
        integrationIds: ['jira'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ProjectKeyInputSchema,
        output: wrappedArrayOutput('versions'),
    })
    public async listProjectVersions(
        input: z.infer<typeof ProjectKeyInputSchema>,
        context: SproutToolContext,
    ) {
        return {
            versions: recordArray(
                await (await this.jira.sdk(context)).projectVersions.getProjectVersions({
                    projectIdOrKey: input.projectKey,
                }),
            ),
        };
    }

}

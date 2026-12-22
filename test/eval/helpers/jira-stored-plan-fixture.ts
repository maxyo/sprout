import 'reflect-metadata';
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {sha256Rfc8785} from '@sprout/core/domain';
import {TaskSchema, TechnicalPlanSchema} from '@sprout/core/contracts';
import type {SproutMutationToolContext, SproutWorkflowToolContext} from '@sprout/sdk';
import type {JiraClientService} from '../../../packages/jira/src/integrations/jira-client.service';
import type {JiraIssueSummary} from '../../../packages/jira/src/contracts/common';
import {buildSproutExpandNode, stripSproutExpands} from '../../../packages/jira/src/domain/jira-adf-document';
import {extractAdfText} from '../../../packages/jira/src/domain/jira-value.utils';
import {decodeStoredPlan} from '../../../packages/jira/src/domain/jira-stored-plan-codec';
import {JiraStoredPlanSchema} from '../../../packages/jira/src/contracts/planning.schemas';
import {JiraPlanningTools, normalizeJiraTask} from '../../../packages/jira/src/tools/jira-planning-tools.service';
import {JiraWorkflowTools, JiraWorkflowQueryService} from '../../../packages/jira/src/tools/jira-workflow-tools.service';
import type {JiraMutationTools} from '../../../packages/jira/src/tools/jira-mutation-tools.service';

const ROOT = path.resolve(__dirname, '../../..');
export const JIRA_FIXTURE_TITLE = 'Reject reservations for blocked customers';
export const JIRA_FIXTURE_DESCRIPTION = 'ReserveInventory must stop creating reservations for customers the inventory service reports as blocked, and the rejection has to be visible to the caller. Keep InventoryClient injected.';
export const EDITED_STEP_INTENT = 'Use isCustomerSuspended as the injected boolean lookup name; do not add isCustomerBlocked. Preserve the customer_blocked result and the focused test.';

export function fixtureBaseSha(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'jira-plan-fixture-base-'));
    try {
        cpSync(path.join(ROOT, 'test/eval/fixtures/typescript-fulfillment-service/repository'), root, {recursive: true});
        const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_AUTHOR_NAME: 'Sprout Eval', GIT_AUTHOR_EMAIL: 'eval@sprout.invalid',
            GIT_COMMITTER_NAME: 'Sprout Eval', GIT_COMMITTER_EMAIL: 'eval@sprout.invalid',
            GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z'};
        const git = (...args: string[]) => execFileSync('git', args, {cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
        git('init', '--initial-branch', 'main', '.');
        git('add', '-A');
        git('commit', '-m', 'base');
        return git('rev-parse', 'HEAD');
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

export function fixtureIssue(key: string, description = JIRA_FIXTURE_DESCRIPTION, descriptionDocument?: unknown): JiraIssueSummary {
    return {key, id: '10001', self: null, webUrl: `https://jira.invalid/browse/${key}`,
        summary: JIRA_FIXTURE_TITLE, description, status: 'To Do', project: 'FUL', issuetype: 'Task', priority: null,
        assignee: {accountId: null, name: null, displayName: null},
        reporter: {accountId: 'fixture-reporter', name: null, displayName: null},
        creator: {accountId: 'fixture-reporter', name: null, displayName: null},
        labels: [], components: [], fixVersions: [], resolution: null, created: null, updated: null, duedate: null,
        parent: null, subtasks: [], issuelinks: [], attachments: [], watches: {}, votes: {},
        descriptionDocument: descriptionDocument ?? paragraphDocument(description)};
}

export function fixtureContext(): SproutMutationToolContext & SproutWorkflowToolContext {
    return {origin: {kind: 'workflow', runId: '11111111-2222-4333-8444-555555555555', stepId: 'publish',
        workflow: {name: 'jira-plan-task', catalogSnapshotId: 'eval-fixture', stepAttemptId: '1', runStartedAt: '2026-01-01T00:00:00.000Z'}},
    action: {idempotencyKey: 'eval-fixture-plan-publication'}} as unknown as SproutMutationToolContext & SproutWorkflowToolContext;
}

export async function capturePublishedPlanFixture(repository: string, issueKey: string, baseSha: string) {
    let issue = fixtureIssue(issueKey);
    let property: unknown = null;
    const calls: string[] = [];
    const client = {
        getIssue: async () => issue,
        getRemoteLinks: async () => [],
        getIssueProperty: async () => property,
        setIssueProperty: async (_context: unknown, _key: string, _propertyKey: string, value: unknown) => {property = value; calls.push('property');},
        sdk: async () => ({issues: {editIssue: async (input: {fields: {description: unknown}}) => {
            issue = {...issue, descriptionDocument: input.fields.description, description: extractAdfText(input.fields.description)};
            calls.push('description');
        }}}),
    } as unknown as JiraClientService;
    const template = z.object({task: TaskSchema, plan: TechnicalPlanSchema}).passthrough().parse(loadYaml(readFileSync(
        path.join(ROOT, 'packages/scm/workflows/develop/evals/develop-full-cycle.inputs.yaml'), 'utf8')));
    const authored = normalizeJiraTask(issue, [], issueKey).task;
    const task = TaskSchema.parse({...template.task, key: authored.key, title: authored.title, description: authored.description});
    const plan = TechnicalPlanSchema.parse({...template.plan,
        taskKey: task.key,
        taskSnapshotHash: calculateCanonicalTaskHash(task),
        sourceSnapshotHash: {...template.plan.sourceSnapshotHash,
            digest: sha256Rfc8785({provider: 'gitlab', repositoryExternalId: '1', repositoryPath: repository, targetBranch: 'main', baseSha})},
        approval: {...template.plan.approval, status: 'exempt', review: null,
            profile: {...template.plan.approval.profile, taskKey: task.key}},
    });
    const publisher = new JiraWorkflowTools(client, {} as JiraMutationTools, new JiraWorkflowQueryService(client));
    const result = await publisher.upsertDescriptionBlock({issueKey, repository, baseRef: 'main', task, plan,
        sourceHash: calculateCanonicalTaskHash(authored).digest}, fixtureContext());
    const stored = JiraStoredPlanSchema.parse(decodeStoredPlan(property));
    TechnicalPlanSchema.parse(stored.plan);
    const observation = await new JiraPlanningTools(client).observeIssue({issueKey}, fixtureContext());
    return {property: {'sprout.technical-plan': property}, descriptionAdf: issue.descriptionDocument,
        result, calls, stored, observation};
}

export function editedPlanDocument(document: unknown): unknown {
    const cloned: unknown = JSON.parse(JSON.stringify(document));
    let changed = false;
    function visit(value: unknown): void {
        if (Array.isArray(value)) {value.forEach(visit); return;}
        if (typeof value !== 'object' || value === null) return;
        const node = value as Record<string, unknown>;
        if (typeof node.text === 'string' && node.text.includes('Extend the injected inventory boundary and ReservationResult')) {
            node.text = ` — ${EDITED_STEP_INTENT}`;
            changed = true;
        }
        Object.values(node).forEach(visit);
    }
    visit(cloned);
    if (!changed) throw new Error('The source plan step to edit was not found.');
    return cloned;
}

export function supersededPlanDocument(): unknown {
    const human = paragraphDocument('What the ticket asks for: reject reservations for blocked customers.');
    return {...human, content: [...human.content, buildSproutExpandNode([
        {kind: 'paragraph', runs: [{text: 'A superseded plan that must not survive this run.'}]},
        {kind: 'paragraph', runs: [{text: 'See https://confluence.invalid/wiki/spaces/FUL/pages/9999/superseded first.'}]},
    ])]};
}

export function authoredDocumentText(document: unknown): string {
    return extractAdfText(stripSproutExpands(document).doc).trim();
}

function paragraphDocument(text: string) {
    return {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text}]}]};
}

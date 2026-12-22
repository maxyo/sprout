import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {isSproutWorkflowFailureError} from '@sprout/sdk';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import type {
    SproutMutationToolContext,
    SproutToolContext,
    SproutWebhookContext,
} from '@sprout/sdk';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type SproutCollectedPackageModule,
} from '@sprout/sdk/package';
import {SproutPackageModule} from '../src/main';

const JIRA_PACKAGE_ROOT = path.resolve(__dirname, '..');

// The glue that used to surround the observation is gone: every projection it
// performed is a JavaScript step of `jira-plan-task`, so only the read that actually
// touches Jira is still a Tool.
const PLANNING_TOOL_IDS = [
    'observe_jira_issue',
] as const;
const READ_TOOL_IDS = [
    'get_current_jira_user',
    'get_jira_attachment',
    'get_jira_board',
    'get_jira_changelog',
    'get_jira_comment',
    'get_jira_create_fields',
    'get_jira_edit_metadata',
    'get_jira_issue',
    'get_jira_project',
    'get_jira_transitions',
    'get_jira_votes',
    'jql_search',
    'list_jira_boards',
    'list_jira_fields',
    'list_jira_issue_types',
    'list_jira_link_types',
    'list_jira_priorities',
    'list_jira_projects',
    'list_jira_remote_links',
    'list_jira_sprint_issues',
    'list_jira_sprints',
    'list_jira_watchers',
    'list_project_components',
    'list_project_versions',
    'list_worklogs',
    'search_jira_issues',
    'search_jira_users',
] as const;
const NORMAL_MUTATING_TOOL_IDS = [
    'add_jira_comment',
    'add_jira_vote',
    'add_jira_watcher',
    'add_worklog',
    'assign_jira_issue',
    'create_jira_issue',
    'create_jira_remote_link',
    'delete_jira_remote_link',
    'edit_jira_comment',
    'edit_jira_issue',
    'link_jira_issues',
    'move_jira_issues_to_backlog',
    'move_jira_issues_to_sprint',
    'remove_jira_vote',
    'remove_jira_watcher',
] as const;
const CRITICAL_MUTATING_TOOL_IDS = [
    'delete_jira_attachment',
    'delete_jira_comment',
    'delete_jira_issue',
    'transition_jira_issue',
] as const;

function readIntegrationAgentToolIds(): Set<string> {
    const source = readFileSync(
        path.join(JIRA_PACKAGE_ROOT, 'agents', 'jira-master.yaml'),
        'utf8',
    );
    const toolsBlock = source.match(/^tools:\n((?: {2}- .+\n)+)/mu)?.[1];
    assert.ok(toolsBlock, 'jira-master tools block');
    return new Set(Array.from(
        toolsBlock.matchAll(/^ {2}- (.+)$/gmu),
        (match) => match[1] ?? '',
    ));
}

void test('Jira integration agent exposes every package tool', () => {
    const granted = readIntegrationAgentToolIds();
    for (const toolId of [
        ...READ_TOOL_IDS,
        ...NORMAL_MUTATING_TOOL_IDS,
        ...CRITICAL_MUTATING_TOOL_IDS,
        'ensure_jira_related_link',
        'upsert_jira_workflow_comment',
    ]) {
        assert.equal(granted.has(toolId), true, `${toolId} must be available`);
    }
});

const WORKFLOW_MUTATION_TOOL_IDS = [
    'create_jira_work_breakdown',
    'upsert_jira_description_block',
    'upsert_jira_progress_block',
    'upsert_jira_workflow_comment',
    'ensure_jira_related_link',
] as const;
const TRIGGER_IDS = [
    'jira.board.created',
    'jira.board.deleted',
    'jira.board.updated',
    'jira.issue.assigned',
    'jira.issue.commented',
    'jira.issue.created',
    'jira.issue.labels_changed',
    'jira.issue.priority_changed',
    'jira.issue.status_changed',
    'jira.issue.transitioned',
    'jira.issue.updated',
    'jira.sprint.closed',
    'jira.sprint.created',
    'jira.sprint.deleted',
    'jira.sprint.started',
    'jira.sprint.updated',
] as const;

void test('Jira keeps production code under src with Nest feature modules', () => {
    for (const file of [
        'jira.module.ts',
        'tools/jira-mutation-tools.service.ts',
        'tools/jira-planning-tools.service.ts',
        'tools/jira-workflow-tools.service.ts',
        'integrations/jira-integration.module.ts',
        'tools/jira-tools.module.ts',
        'webhooks/jira-webhooks.module.ts',
    ]) {
        assert.equal(
            existsSync(path.join(JIRA_PACKAGE_ROOT, 'src', file)),
            true,
            file,
        );
    }
    for (const legacyPath of ['main.ts', 'contracts', 'integrations']) {
        assert.equal(
            existsSync(path.join(JIRA_PACKAGE_ROOT, legacyPath)),
            false,
            legacyPath,
        );
    }
    assert.equal(existsSync(path.join(JIRA_PACKAGE_ROOT, 'src', 'actions')), false);
    assert.equal(
        existsSync(path.join(JIRA_PACKAGE_ROOT, 'src', 'functions')),
        false,
    );
    assert.equal(
        readFileSync(
            path.join(JIRA_PACKAGE_ROOT, 'src', 'contracts', 'index.ts'),
            'utf8',
        ).trim(),
        [
            "export * from './planning.schemas';",
            "export * from './schemas';",
            "export type * from './types';",
        ].join('\n'),
    );
    const mutationToolSource = readFileSync(
        path.join(
            JIRA_PACKAGE_ROOT,
            'src',
            'tools',
            'jira-mutation-tools.service.ts',
        ),
        'utf8',
    );
    assert.doesNotMatch(mutationToolSource, /\bWorkflowAction\b/u);
    assert.doesNotMatch(mutationToolSource, /protected readonly operation/u);
    assert.doesNotMatch(
        mutationToolSource,
        /public async (?:inspect|dispatch|reconcile)/u,
    );
    assert.doesNotMatch(
        mutationToolSource,
        /\b(?:applyObservedMutation|mutationPlan|observe[A-Z]|mutate[A-Z])/u,
    );
    assert.equal(
        existsSync(path.join(
            JIRA_PACKAGE_ROOT,
            'src',
            'integrations',
            'jira-package-tool.service.ts',
        )),
        false,
    );
    const integrationSource = readFileSync(
        path.join(
            JIRA_PACKAGE_ROOT,
            'src',
            'integrations',
            'jira-integration.service.ts',
        ),
        'utf8',
    );
    assert.doesNotMatch(integrationSource, /\bJiraNormalizedWebhookPayload\b/u);
    assert.doesNotMatch(integrationSource, /\brequireJiraWebhookContext\b/u);
    const webhookContractsSource = readFileSync(
        path.join(
            JIRA_PACKAGE_ROOT,
            'src',
            'contracts',
            'webhook.schemas.ts',
        ),
        'utf8',
    );
    assert.match(webhookContractsSource, /\bJiraNormalizedWebhookPayloadSchema\b/u);
    assert.match(webhookContractsSource, /\bJiraWebhookRequest\b/u);
    const operationContractsSource = readFileSync(
        path.join(
            JIRA_PACKAGE_ROOT,
            'src',
            'contracts',
            'operation.schemas.ts',
        ),
        'utf8',
    );
    const contractTypesSource = readFileSync(
        path.join(JIRA_PACKAGE_ROOT, 'src', 'contracts', 'types.ts'),
        'utf8',
    );
    assert.doesNotMatch(operationContractsSource, /\bJiraMutationDefinition\b/u);
    assert.doesNotMatch(contractTypesSource, /\bJiraMutationDefinition\b/u);
    assert.deepEqual(readSproutNestPackage(SproutPackageModule)?.metadata, {
        apiVersion: 1,
        name: '@sprout/jira',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {name: '@sprout/core', range: '^3.0.0'},
            {name: '@sprout/confluence', range: '^3.0.0'},
            {name: '@sprout/scm', range: '^3.0.0'},
        ],
        workflows: {directory: 'workflows'},
        agents: {directory: 'agents'},
    });
    assert.deepEqual(
        readSproutPackageModuleDescriptorProviders(SproutPackageModule)
            .map(({name}) => name),
        [
            'JiraIntegrationService',
            'JiraToolGroup',
            'JiraMutationTools',
            'JiraPlanningTools',
            'JiraWorkflowTools',
            'JiraWebhookService',
        ],
    );
});

void test('Jira planning is one workflow with one local intake agent', () => {
    const workflowRoot = path.join(JIRA_PACKAGE_ROOT, 'workflows');
    assert.deepEqual(
        readdirSync(workflowRoot).sort(),
        ['jira-develop', 'jira-plan-task'],
    );
    // The child workflows and the discovery agent they existed to feed are gone.
    for (const removed of [
        path.join(workflowRoot, 'hydrate-task'),
        path.join(workflowRoot, 'jira-plan-task', 'plan-and-publish'),
        path.join(workflowRoot, 'jira-plan-task', 'agents', 'repository-discovery.yaml'),
    ]) {
        assert.equal(existsSync(removed), false, removed);
    }

    const workflow = readFileSync(
        path.join(workflowRoot, 'jira-plan-task', 'workflow.yaml'),
        'utf8',
    );
    // The whole cycle is one graph, so the guard read and the mutation it
    // protects cannot end up in different runs.
    for (const stepId of [
        'observe:',
        'memory-context:',
        'intake:',
        'plannable:',
        'plan:',
        're-observe:',
        'guard:',
        'publish:',
        'remember:',
        'reason:',
    ]) {
        assert.match(workflow, new RegExp(`^ {2}${stepId}$`, 'mu'), stepId);
    }
    assert.doesNotMatch(workflow, /workflow: (?:hydrate-task|plan-and-publish)/u);
    assert.match(workflow, /^ {4}workflow: plan-task$/mu);
    // Planning reviews and revises its own output and states the decision on it,
    // so this workflow must not run a second review or a second approval pass.
    assert.doesNotMatch(workflow, /workflow: (?:review-plan|approve-plan)/u);
    assert.match(workflow, /^ {4}toolMode: read_only$/mu);

    const intake = readFileSync(
        path.join(workflowRoot, 'jira-plan-task', 'agents', 'task-intake.yaml'),
        'utf8',
    );
    assert.match(intake, /^name: task-intake$/mu);
    assert.match(intake, /^ {2}outputSchema: sprout:\/\/contracts\/jira-task-intake$/mu);
    // The intake agent must stay read-only in its own declaration too: nothing
    // in it may reach a Jira, Confluence or GitLab mutation.
    for (const forbidden of ['edit_jira_issue', 'add_jira_comment', 'update_confluence_page']) {
        assert.equal(intake.includes(forbidden), false, forbidden);
    }
});

void test('jira-develop orchestrates and owns exactly one interpreting agent', () => {
    const developRoot = path.join(JIRA_PACKAGE_ROOT, 'workflows', 'jira-develop');
    const workflow = readFileSync(path.join(developRoot, 'workflow.yaml'), 'utf8');

    for (const stepId of [
        'observe:',
        'interpret-edits:',
        'stored:',
        'plan:',
        'resolved:',
        'start:',
        'develop:',
        'finish:',
        'review-loop:',
        'ready:',
        'comment:',
        'verification-state:',
        'result:',
    ]) {
        assert.match(workflow, new RegExp(`^ {2}${stepId}$`, 'mu'), stepId);
    }
    // The substantial model work still lives in a child: planning inside
    // `jira-plan-task`, code inside `develop`. The one prompt this workflow owns
    // reads a diff of a hand-edited plan block and produces planner inputs from
    // it — it decides nothing and writes nothing.
    assert.deepEqual(
        readdirSync(path.join(developRoot, 'agents')).sort(),
        ['plan-edit-interpreter.yaml'],
    );
    assert.match(workflow, /^ {4}agent: plan-edit-interpreter$/mu);
    assert.equal((workflow.match(/^ {4}agent: /gmu) ?? []).length, 1);
    // The plan is never republished from here: publishing is planning's job,
    // and a second writer of the block would race the first.
    assert.doesNotMatch(workflow, /upsert_jira_description_block/u);

    const interpreter = readFileSync(
        path.join(developRoot, 'agents', 'plan-edit-interpreter.yaml'),
        'utf8',
    );
    assert.match(interpreter, /^name: plan-edit-interpreter$/mu);
    assert.match(interpreter, /^ {2}outputSchema: sprout:\/\/contracts\/jira-plan-edit-inputs$/mu);
    // One diff, one small model, and no tools at all: the interpreter reads what
    // it was handed and nothing else, which is what makes an untrusted diff safe
    // to put in front of a model.
    assert.match(interpreter, /^ {2}profile: fast$/mu);
    assert.match(interpreter, /^tools: \[\]$/mu);
    assert.match(interpreter, /^ {2}mode: direct$/mu);
    assert.doesNotMatch(interpreter, /^requiredIntegrations:$/mu);
    // The plan itself never reaches the prompt: only the diff does.
    assert.doesNotMatch(workflow, /diff: \$\{steps\.observe\.output\.storedPlan\./u);
});

function descriptorsById<T extends Readonly<{id: string}>>(
    descriptors: readonly T[],
): ReadonlyMap<string, T> {
    return new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
}

type JiraHarness = Readonly<{
    artifact: SproutCollectedPackageModule;
    live: SproutCollectedPackageModule;
    moduleRef: TestingModule;
}>;

let artifact: SproutCollectedPackageModule | undefined;
let harnessPromise: Promise<JiraHarness> | undefined;

function loadJiraArtifact(): SproutCollectedPackageModule {
    artifact ??= collectSproutPackageModuleArtifactContribution(SproutPackageModule);
    return artifact;
}

async function createJiraHarness(): Promise<JiraHarness> {
    const moduleRef = await Test.createTestingModule({
        imports: [SproutPackageModule],
    }).compile();
    try {
        await moduleRef.init();
        const providerClasses = readSproutPackageModuleDescriptorProviders(
            SproutPackageModule,
        );
        assert.ok(providerClasses.length > 0);
        const providerInstances = providerClasses.map((providerClass) =>
            moduleRef.get<object>(providerClass),
        );
        return {
            artifact: loadJiraArtifact(),
            live: collectSproutPackageModuleContribution(
                SproutPackageModule,
                providerInstances,
            ),
            moduleRef,
        };
    } catch (error) {
        await moduleRef.close();
        throw error;
    }
}

function loadJiraHarness(): Promise<JiraHarness> {
    harnessPromise ??= createJiraHarness();
    return harnessPromise;
}

async function loadJiraPackage() {
    const {live} = await loadJiraHarness();
    const definition = live.contribution;
    return {
        definition,
        descriptors: {
            integrations: descriptorsById(definition.integrations),
            tools: descriptorsById(definition.tools),
            webhooks: descriptorsById(definition.webhooks),
        },
    };
}

after(async () => {
    const promise = harnessPromise;
    if (promise === undefined) return;
    const harness = await promise.catch(() => undefined);
    await harness?.moduleRef.close();
});

function sorted(values: Iterable<string>): string[] {
    return [...values].sort((left, right) => left.localeCompare(right));
}

function jsonClone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function jiraContext(
    responses: readonly Readonly<{status: number; body: string}>[],
): {context: SproutToolContext; requests: Array<Record<string, unknown>>} {
    const requests: Array<Record<string, unknown>> = [];
    let responseIndex = 0;
    const context: SproutToolContext = {
        signal: new AbortController().signal,
        package: {
            name: '@sprout/jira',
            version: '1.0.0',
            configRevision: 'config-1',
        },
        host: {
            async invoke(request): Promise<unknown> {
                assert.equal(request.capability, 'integration.http');
                assert.equal(request.operation, 'request');
                assert.ok(typeof request.input === 'object' && request.input !== null);
                requests.push(request.input as Record<string, unknown>);
                const response = responses[responseIndex];
                responseIndex += 1;
                assert.ok(response, `Unexpected HTTP request #${responseIndex}.`);
                return {status: response.status, headers: {}, body: response.body};
            },
        },
        integration: {
            provider: 'jira',
            config: {
                url: 'https://jira.example.test',
                oauthClientId: '',
                oauthClientSecret: '',
                oauthScopes: [],
                webhookToken: 'webhook-secret',
                httpTimeoutMs: 30_000,
            },
            credential: {
                authType: 'pat_bearer',
                accessToken: 'jira-user-secret',
                refreshToken: null,
                expiresAt: null,
                accountId: 'user-1',
                scopes: null,
            },
            connection: {
                ref: 'connection:jira-user',
                packageName: '@sprout/jira',
                packageVersion: '1.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'config-1',
            },
        },
        origin: {
            kind: 'workflow',
            runId: 'run-jira-package',
            stepId: 'jira-step',
            workflow: {
                name: 'jira-package-test',
                catalogSnapshotId: 'catalog-test',
                stepAttemptId: 'attempt-test',
                runStartedAt: null,
            },
        },
        caller: {teamId: 'team-jira-package'},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/jira',
            version: '1.0.0',
            artifactDigest: `sha256:${'a'.repeat(64)}`,
            configRevision: 'config-1',
        },
    };
    return {context, requests};
}

function mutationContext(
    context: SproutToolContext,
    idempotencyKey: string,
): SproutMutationToolContext {
    return {
        ...context,
        action: {
            idempotencyKey,
            actionSetId: 'jira-test-action-set',
            actionId: 'jira-test-action',
            approvalLevel: 'critical',
        },
    };
}

void test('Jira package owns the exact provider, tool and trigger inventory', async () => {
    const {artifact, live} = await loadJiraHarness();
    const definition = artifact.contribution;
    const descriptors = {
        integrations: descriptorsById(definition.integrations),
        tools: descriptorsById(definition.tools),
        webhooks: descriptorsById(definition.webhooks),
    };
    const packageJson = JSON.parse(
        readFileSync(path.join(JIRA_PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as {
        name: string;
        version: string;
        peerDependencies?: Record<string, string>;
    };

    assert.equal(packageJson.name, '@sprout/jira');
    assert.equal(packageJson.version, '3.0.0');
    assert.equal(packageJson.peerDependencies?.['@sprout/sdk'], '^1.0.0');
    assert.deepEqual(artifact.workflows, {directory: 'workflows'});
    assert.deepEqual(
        live.contribution.tools.map(({id}) => id),
        definition.tools.map(({id}) => id),
    );
    const mutationOrder = [
        'transition_jira_issue',
        'create_jira_issue',
        'edit_jira_issue',
        'delete_jira_issue',
        'assign_jira_issue',
        'add_jira_comment',
        'edit_jira_comment',
        'delete_jira_comment',
        'link_jira_issues',
        'add_worklog',
        'delete_jira_attachment',
        'create_jira_remote_link',
        'delete_jira_remote_link',
        'add_jira_watcher',
        'remove_jira_watcher',
        'add_jira_vote',
        'remove_jira_vote',
        'move_jira_issues_to_sprint',
        'move_jira_issues_to_backlog',
    ];
    assert.deepEqual(sorted(definition.tools.map(({id}) => id)), sorted([
        ...PLANNING_TOOL_IDS,
        ...WORKFLOW_MUTATION_TOOL_IDS,
        'search_jira_issues',
        'get_jira_issue',
        'jql_search',
        'list_jira_issue_types',
        'get_jira_create_fields',
        'get_jira_edit_metadata',
        'list_jira_fields',
        'list_jira_priorities',
        'list_jira_link_types',
        'get_jira_changelog',
        'get_jira_transitions',
        'get_jira_comment',
        'list_worklogs',
        'get_jira_attachment',
        'list_jira_remote_links',
        'list_jira_watchers',
        'get_jira_votes',
        'list_jira_boards',
        'get_jira_board',
        'list_jira_sprints',
        'list_jira_sprint_issues',
        'get_jira_project',
        'list_jira_projects',
        'search_jira_users',
        'get_current_jira_user',
        'list_project_components',
        'list_project_versions',
        ...mutationOrder,
    ]));
    assert.deepEqual(definition.triggers.map(({id}) => id), [
        'jira.issue.created',
        'jira.issue.updated',
        'jira.issue.transitioned',
        'jira.issue.commented',
        'jira.issue.assigned',
        'jira.issue.priority_changed',
        'jira.issue.status_changed',
        'jira.issue.labels_changed',
        'jira.sprint.created',
        'jira.sprint.updated',
        'jira.sprint.deleted',
        'jira.sprint.started',
        'jira.sprint.closed',
        'jira.board.created',
        'jira.board.updated',
        'jira.board.deleted',
    ]);
    for (const tool of definition.tools) {
        assert.equal(typeof tool.handler, 'function');
    }
    assert.deepEqual(
        sorted(definition.tools.filter(({effect}) => effect === 'read').map(({id}) => id)),
        sorted([...READ_TOOL_IDS, ...PLANNING_TOOL_IDS]),
    );
    assert.deepEqual(
        sorted(definition.tools.filter(({effect}) => effect === 'mutation').map(({id}) => id)),
        sorted([
            ...NORMAL_MUTATING_TOOL_IDS,
            ...CRITICAL_MUTATING_TOOL_IDS,
            ...WORKFLOW_MUTATION_TOOL_IDS,
        ]),
    );
    assert.equal(definition.tools.length, 52);
    assert.deepEqual(definition.webhooks.map(({id}) => id), ['jira.webhook']);
    assert.deepEqual(sorted(definition.triggers.map(({id}) => id)), [...TRIGGER_IDS]);
    assert.deepEqual(definition.requiredHostCapabilities, ['integration.http']);
    assert.deepEqual(
        definition.tools.map(({integrationIds}) => integrationIds),
        definition.tools.map(() => ['jira']),
    );

    const integration = descriptors.integrations.get('jira');
    assert.ok(integration);
    assert.equal(integration.label, 'Jira');
    assert.equal(integration.order, 20);
    assert.deepEqual(jsonClone(integration.capabilities), {oauth: true, pat: true});
    assert.deepEqual(integration.configSecretFields, ['oauthClientSecret', 'webhookToken']);
    assert.deepEqual(integration.credentialSecretFields, ['accessToken', 'refreshToken']);
    assert.equal(integration.credentialSchemaVersion, 1);
    assert.equal(integration.config.safeParse({
        url: 'https://jira.example.test',
    }).success, true);
    assert.equal(integration.config.safeParse({
        url: 'https://user:secret@jira.example.test',
    }).success, false);
    for (const authType of ['oauth', 'pat_bearer', 'pat_basic'] as const) {
        assert.equal(integration.credential.safeParse({
            authType,
            accessToken: authType === 'pat_basic' ? 'user@example.test:token' : 'token',
            refreshToken: null,
            expiresAt: null,
            accountId: 'account',
            scopes: null,
        }).success, true);
    }
});

void test('every mutating Jira tool has an explicit effect and approval floor', async () => {
    const {descriptors} = await loadJiraPackage();
    const criticalToolIds = new Set<string>(CRITICAL_MUTATING_TOOL_IDS);
    for (const toolId of [...NORMAL_MUTATING_TOOL_IDS, ...CRITICAL_MUTATING_TOOL_IDS]) {
        const tool = descriptors.tools.get(toolId);
        assert.ok(tool);
        assert.equal(tool.effect, 'mutation');
        assert.equal(tool.idempotent, true);
        assert.equal(typeof tool.handler, 'function');
        assert.ok('output' in tool);
        assert.equal(
            tool.approvalFloor,
            criticalToolIds.has(toolId)
                ? 'critical'
                : 'normal',
        );
    }
    for (const toolId of [
        'create_jira_work_breakdown',
        'ensure_jira_related_link',
        'upsert_jira_workflow_comment',
        'upsert_jira_description_block',
        'upsert_jira_progress_block',
    ]) {
        const tool = descriptors.tools.get(toolId);
        assert.ok(tool);
        assert.equal(tool.effect, 'mutation');
        assert.equal(tool.idempotent, true);
        assert.equal(typeof tool.handler, 'function');
        assert.equal(tool.approvalFloor, 'normal');
    }
});

void test('Jira workflow-only tools have exact workflow visibility', async () => {
    const {descriptors} = await loadJiraPackage();
    for (const toolId of PLANNING_TOOL_IDS) {
        const tool = descriptors.tools.get(toolId);
        assert.ok(tool);
        assert.deepEqual(tool.surfaces, ['workflow']);
        assert.ok((tool.visibility?.allowedWorkflows?.length ?? 0) > 0, toolId);
    }
    const description = descriptors.tools.get('upsert_jira_description_block');
    assert.ok(description);
    assert.deepEqual(description.surfaces, ['workflow']);
    // Publishing stays planning's alone. The observation is shared, because
    // `jira-develop` reads the same issue to decide whether it has to plan.
    assert.deepEqual(description.visibility?.allowedWorkflows, ['jira-plan-task']);
    const observe = descriptors.tools.get('observe_jira_issue');
    assert.ok(observe);
    assert.deepEqual(
        observe.visibility?.allowedWorkflows,
        ['jira-develop', 'jira-plan-task'],
    );

    for (const toolId of ['ensure_jira_related_link', 'upsert_jira_workflow_comment']) {
        const tool = descriptors.tools.get(toolId);
        assert.ok(tool);
        assert.deepEqual(tool.surfaces, ['agent', 'workflow']);
    }
});

void test('Jira defers merged-change finalization until an owning workflow exists', async () => {
    const {descriptors} = await loadJiraPackage();
    assert.equal(descriptors.tools.has('finalize_jira_merged_change'), false);
});

void test('mutating Jira tool handlers execute the canonical implementation', async () => {
    const {descriptors} = await loadJiraPackage();
    const tool = descriptors.tools.get('delete_jira_issue');
    assert.ok(tool);
    const invocation = jiraContext([{status: 404, body: '{}'}]);

    assert.deepEqual(await tool.handler(
        {issueKey: 'ACME-404'},
        mutationContext(invocation.context, 'jira-tool-delete-key'),
    ), {
        ok: true,
        message: 'Jira mutation "delete_jira_issue" was already applied.',
    });
    assert.equal(invocation.requests.length, 1);
    assert.equal(invocation.requests[0]?.method, 'GET');
});

void test('Jira work breakdown creates issues without the epic Jira refused and links them', async () => {
    const {descriptors} = await loadJiraPackage();
    const tool = descriptors.tools.get('create_jira_work_breakdown');
    assert.ok(tool);
    assert.deepEqual(tool.surfaces, ['workflow']);
    const empty = {status: 200, body: JSON.stringify({issues: []})};
    const invocation = jiraContext([
        empty,
        {status: 400, body: JSON.stringify({errors: {issuetype: 'Specify a valid issue type'}})},
        empty,
        {status: 201, body: JSON.stringify({id: '10001', key: 'PAY-1'})},
        empty,
        {status: 201, body: JSON.stringify({id: '10002', key: 'PAY-2'})},
        {status: 200, body: JSON.stringify({id: '10001', key: 'PAY-1', fields: {summary: 'First', issuelinks: []}})},
        {status: 201, body: ''},
    ]);

    const output = await tool.handler({
        project: 'PAY',
        labels: ['sprout-task-analysis'],
        epic: {summary: 'Analysis', description: 'Epic body'},
        issues: [
            {summary: 'First', description: 'One'},
            {summary: 'Second', description: 'Two'},
        ],
        links: [{blocker: 0, blocked: 1}],
    }, mutationContext(invocation.context, 'breakdown-key'));

    assert.deepEqual(output, {
        ok: true,
        epic: {key: null, url: null, error: 'Jira API returned HTTP 400: issuetype: Specify a valid issue type'},
        issues: [
            {index: 0, key: 'PAY-1', url: 'https://jira.example.test/browse/PAY-1', parented: false, error: null},
            {index: 1, key: 'PAY-2', url: 'https://jira.example.test/browse/PAY-2', parented: false, error: null},
        ],
        links: [{blocker: 0, blocked: 1, linked: true, error: null}],
    });
    const created = invocation.requests
        .filter((request) => request.method === 'POST' && String(request.url).endsWith('/rest/api/3/issue'))
        .map((request) => JSON.parse(String(request.body)) as {fields: {labels: string[]; parent?: unknown}});
    assert.equal(created.length, 3);
    const idempotencyLabels = created.map(({fields}) => fields.labels.find((label) => label.startsWith('sprout-idem-')));
    assert.equal(new Set(idempotencyLabels).size, 3);
    assert.ok(created.every(({fields}) => fields.parent === undefined));
});

void test('Jira transition tool owns preflight, mutation and idempotent replay', async () => {
    const {descriptors} = await loadJiraPackage();
    const transition = descriptors.tools.get('transition_jira_issue');
    assert.ok(transition);
    const invocation = jiraContext([
        {
            status: 200,
            body: JSON.stringify({
                id: '10001',
                key: 'PAY-42',
                fields: {status: {name: 'In Progress'}},
            }),
        },
        {
            status: 200,
            body: JSON.stringify({
                transitions: [{id: '41', name: 'Done', to: {name: 'Done'}}],
            }),
        },
        {status: 204, body: ''},
    ]);
    const result = await transition.handler({
        issueKey: 'PAY-42',
        targetStatus: 'Done',
    }, mutationContext(invocation.context, 'jira-transition-PAY-42-Done'));

    assert.deepEqual(jsonClone(result), {
        ok: true,
        message: 'PAY-42 transitioned to "Done".',
    });
    assert.deepEqual(invocation.requests.map(({method}) => method), ['GET', 'GET', 'POST']);
    assert.match(
        String(invocation.requests[0]?.url),
        /^https:\/\/jira\.example\.test\/rest\/api\/3\/issue\/PAY-42(?:\?|$)/u,
    );
    assert.equal(
        (invocation.requests[0]?.headers as Record<string, unknown>).Authorization,
        'Bearer jira-user-secret',
    );

    const replay = jiraContext([{
        status: 200,
        body: JSON.stringify({
            id: '10001',
            key: 'PAY-42',
            fields: {status: {name: 'Done'}},
        }),
    }]);
    assert.deepEqual(jsonClone(await transition.handler({
        issueKey: 'PAY-42',
        targetStatus: 'Done',
    }, mutationContext(replay.context, 'jira-transition-PAY-42-Done'))), {
        ok: true,
        message: 'Jira mutation "transition_jira_issue" was already applied.',
    });
    assert.deepEqual(replay.requests.map(({method}) => method), ['GET']);
});

void test('Jira comment and worklog tools persist deterministic digest markers', async () => {
    const {descriptors} = await loadJiraPackage();
    const comment = descriptors.tools.get('add_jira_comment');
    const worklog = descriptors.tools.get('add_worklog');
    assert.ok(comment);
    assert.ok(worklog);

    const commentInvocation = jiraContext([
        {status: 200, body: JSON.stringify({comments: []})},
        {status: 201, body: JSON.stringify({id: '501'})},
    ]);
    assert.deepEqual(jsonClone(await comment.handler({
        issueKey: 'PAY-42',
        text: 'Published by Sprout',
    }, mutationContext(commentInvocation.context, 'jira-comment-PAY-42'))), {
        ok: true,
        message: 'Comment added to PAY-42.',
    });
    const commentBody = JSON.parse(String(commentInvocation.requests[1]?.body)) as {
        properties: Array<{key: string; value: {digest: string}}>;
    };
    assert.equal(commentBody.properties[0]?.key, 'sprout.tool-idempotency');
    assert.match(commentBody.properties[0]?.value.digest ?? '', /^[a-f0-9]{64}$/u);
    assert.notEqual(commentBody.properties[0]?.value.digest, 'jira-comment-PAY-42');

    const legacyCommentInvocation = jiraContext([{
        status: 200,
        body: JSON.stringify({comments: [{
            body: {
                type: 'doc',
                version: 1,
                content: [{
                    type: 'paragraph',
                    content: [{type: 'text', text: 'Published by Sprout'}],
                }],
            },
            properties: [{
                key: 'sprout.function-idempotency',
                value: commentBody.properties[0]?.value.digest,
            }],
        }]}),
    }]);
    assert.deepEqual(await comment.handler({
        issueKey: 'PAY-42',
        text: 'Published by Sprout',
    }, mutationContext(legacyCommentInvocation.context, 'jira-comment-PAY-42')), {
        ok: true,
        message: 'Jira mutation "add_jira_comment" was already applied.',
    });
    assert.deepEqual(legacyCommentInvocation.requests.map(({method}) => method), ['GET']);

    const currentCommentInvocation = jiraContext([{
        status: 200,
        body: JSON.stringify({comments: [{
            body: {
                type: 'doc',
                version: 1,
                content: [{
                    type: 'paragraph',
                    content: [{type: 'text', text: 'Published by Sprout'}],
                }],
            },
            properties: [{
                key: 'sprout.tool-idempotency',
                value: {digest: commentBody.properties[0]?.value.digest},
            }],
        }]}),
    }]);
    assert.deepEqual(await comment.handler({
        issueKey: 'PAY-42',
        text: 'Published by Sprout',
    }, mutationContext(currentCommentInvocation.context, 'jira-comment-PAY-42')), {
        ok: true,
        message: 'Jira mutation "add_jira_comment" was already applied.',
    });
    assert.deepEqual(currentCommentInvocation.requests.map(({method}) => method), ['GET']);

    const worklogInvocation = jiraContext([
        {status: 200, body: JSON.stringify({worklogs: []})},
        {status: 201, body: JSON.stringify({id: '701'})},
    ]);
    assert.deepEqual(jsonClone(await worklog.handler({
        issueKey: 'PAY-42',
        timeSpent: '1h',
        comment: 'Investigation',
    }, mutationContext(worklogInvocation.context, 'jira-worklog-PAY-42'))), {
        ok: true,
        message: 'Logged 1h on PAY-42.',
    });
    const worklogBody = JSON.parse(String(worklogInvocation.requests[1]?.body)) as {
        properties: Array<{key: string; value: {digest: string}}>;
    };
    assert.equal(worklogBody.properties[0]?.key, 'sprout.tool-idempotency');
    assert.match(worklogBody.properties[0]?.value.digest ?? '', /^[a-f0-9]{64}$/u);
    assert.notEqual(
        worklogBody.properties[0]?.value.digest,
        commentBody.properties[0]?.value.digest,
    );
});

void test('Jira mutation errors expose bounded provider validation details', async () => {
    const {descriptors} = await loadJiraPackage();
    const comment = descriptors.tools.get('add_jira_comment');
    assert.ok(comment);
    const invocation = jiraContext([
        {status: 200, body: JSON.stringify({comments: []})},
        {
            status: 400,
            body: JSON.stringify({
                errorMessages: ['Invalid request payload.'],
                errors: {comment: 'Comment body is not valid!'},
            }),
        },
    ]);

    await assert.rejects(
        async () => comment.handler({issueKey: 'PAY-42', text: 'Comment'},
            mutationContext(invocation.context, 'jira-comment-invalid')),
        /Jira API returned HTTP 400: Invalid request payload.; comment: Comment body is not valid!/u,
    );
});

void test('Jira tools reject conflicting remote-link state without mutation', async () => {
    const {descriptors} = await loadJiraPackage();
    const createRemoteLink = descriptors.tools.get('create_jira_remote_link');
    assert.ok(createRemoteLink);
    const request = {
        issueKey: 'PAY-42',
        url: 'https://git.example.test/project/merge_requests/7',
        title: 'Merge request 7',
        relationship: 'implements',
    };
    const firstInvocation = jiraContext([
        {status: 200, body: JSON.stringify([])},
        {status: 200, body: JSON.stringify([])},
        {status: 201, body: JSON.stringify({id: 7})},
    ]);
    const createdResult = await createRemoteLink.handler(
        request,
        mutationContext(firstInvocation.context, 'jira-remote-link-PAY-42'),
    );
    const createdBody = JSON.parse(String(firstInvocation.requests[2]?.body)) as {
        globalId: string;
    };
    assert.match(createdBody.globalId, /^sprout-tool:[a-f0-9]{64}$/u);
    assert.deepEqual(jsonClone(createdResult), {
        ok: true,
        remoteLink: {
            id: 7,
            globalId: createdBody.globalId,
            url: request.url,
            title: request.title,
            summary: null,
            relationship: request.relationship,
            applicationName: null,
            applicationType: null,
        },
    });

    const legacyGlobalId = createdBody.globalId.replace('sprout-tool:', 'sprout-function:');
    const legacy = {
        id: 6,
        globalId: legacyGlobalId,
        relationship: 'implements',
        object: {url: request.url, title: request.title},
    };
    const legacyInvocation = jiraContext([
        {status: 200, body: JSON.stringify([])},
        {status: 200, body: JSON.stringify([legacy])},
    ]);
    const legacyResult = await createRemoteLink.handler(
        request,
        mutationContext(legacyInvocation.context, 'jira-remote-link-PAY-42'),
    );
    assert.deepEqual(jsonClone(legacyResult), {
        ok: true,
        remoteLink: {
            id: 6,
            globalId: legacyGlobalId,
            url: request.url,
            title: request.title,
            summary: null,
            relationship: request.relationship,
            applicationName: null,
            applicationType: null,
        },
    });
    assert.deepEqual(legacyInvocation.requests.map(({method}) => method), ['GET', 'GET']);

    const duplicate = {
        id: 7,
        globalId: createdBody.globalId,
        relationship: 'implements',
        object: {url: request.url, title: request.title},
    };
    const duplicateInvocation = jiraContext([
        {
            status: 200,
            body: JSON.stringify([duplicate, {...duplicate, id: 8}]),
        },
        {status: 200, body: JSON.stringify([])},
    ]);
    await assert.rejects(
        async () => createRemoteLink.handler(
            request,
            mutationContext(duplicateInvocation.context, 'jira-remote-link-PAY-42'),
        ),
        (error: unknown) => {
            assert.equal(isSproutWorkflowFailureError(error), true);
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'assertion',
                code: 'jira.create_jira_remote_link.precondition_failed',
                retryable: false,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.deepEqual(duplicateInvocation.requests.map(({method}) => method), ['GET', 'GET']);
});

void test('Jira workflow tools return business values without action envelopes', async () => {
    const {descriptors} = await loadJiraPackage();
    const ensureLink = descriptors.tools.get('ensure_jira_related_link');
    const upsertComment = descriptors.tools.get('upsert_jira_workflow_comment');
    assert.ok(ensureLink);
    assert.ok(upsertComment);

    const selfLink = jiraContext([]);
    const selfLinkResult = await ensureLink.handler({
        issueKey: 'PAY-42',
        relatedIssueKey: 'PAY-42',
        linkType: 'Relates',
        dryRun: false,
    }, mutationContext(selfLink.context, 'jira-link-self'));
    assert.deepEqual(jsonClone(selfLinkResult), {
        issueKey: 'PAY-42',
        relatedIssueKey: 'PAY-42',
        linkType: 'Relates',
        dryRun: false,
        status: 'skipped',
        toolCall: null,
        reason: 'Issue cannot be linked to itself.',
    });

    const dryRun = jiraContext([{
        status: 200,
        body: JSON.stringify({
            id: '10001',
            key: 'PAY-42',
            fields: {issuelinks: []},
        }),
    }]);
    assert.deepEqual(jsonClone(await ensureLink.handler({
        issueKey: 'PAY-42',
        relatedIssueKey: 'PAY-41',
        linkType: 'Relates',
        dryRun: true,
    }, mutationContext(dryRun.context, 'jira-link-dry-run'))), {
        issueKey: 'PAY-42',
        relatedIssueKey: 'PAY-41',
        linkType: 'Relates',
        dryRun: true,
        status: 'planned',
        toolCall: {
            toolId: 'link_jira_issues',
            input: {
                inwardIssue: 'PAY-41',
                outwardIssue: 'PAY-42',
                linkType: 'Relates',
            },
        },
        reason: null,
    });
    assert.deepEqual(dryRun.requests.map(({method}) => method), ['GET']);

    const text = '<!-- sprout:workflow -->\nAlready published';
    const commentInvocation = jiraContext([{
        status: 200,
        body: JSON.stringify({comments: [{
            id: '501',
            body: {
                type: 'doc',
                version: 1,
                content: [{
                    type: 'paragraph',
                    content: [{type: 'text', text}],
                }],
            },
        }]}),
    }]);
    const commentResult = await upsertComment.handler({
        issueKey: 'PAY-42',
        marker: '<!-- sprout:workflow -->',
        text,
    }, mutationContext(commentInvocation.context, 'jira-workflow-comment'));
    assert.deepEqual(jsonClone(commentResult), {
        ok: true,
        action: 'existing',
        commentId: '501',
        comment: {
            id: '501',
            text,
            createdAt: '',
            updatedAt: null,
            author: 'unknown',
            authorAccountId: null,
        },
    });
    assert.deepEqual(commentInvocation.requests.map(({method}) => method), ['GET']);
});

/**
 * The mutation takes the plan whole — decision included — and renders the block
 * itself, so a request is a plan reference rather than a document. Only the
 * fields the renderer reads are declared here.
 */
function blockRequest(summary = 'The plan.', description = 'What the ticket asks for.'): Record<string, unknown> {
    const task = {key: 'jira:PAY-42', title: 'PAY-42', description, target: null,
        acceptanceCriteria: [], requirements: [], constraints: [], decisions: [], dependencies: [],
        references: [], artifacts: [], openQuestions: []};
    const taskSnapshotHash = calculateCanonicalTaskHash(task);
    return {
        task,
        sourceHash: taskSnapshotHash.digest,
        issueKey: 'PAY-42',
        repository: 'team/publisher',
        baseRef: 'main',
        plan: {
            taskSnapshotHash,
            summary,
            approach: 'Wrap the publish call.',
            complexity: {level: 'low'},
            steps: [{title: 'Wrap publish', description: 'Add retry with backoff.'}],
            risks: [],
            testing: {strategy: 'Unit test the retry boundary.', cases: []},
            questions: [],
            approval: {
                status: 'exempt',
                review: null,
                profile: {kind: 'bug', scope: 'local', criticality: 'low', confidence: 'high'},
            },
        },
    };
}

void test('Jira description block is spliced into the description, never over it', async () => {
    const {descriptors} = await loadJiraPackage();
    const subject = descriptors.tools.get('upsert_jira_description_block');
    assert.ok(subject);

    const human = {type: 'paragraph', content: [{type: 'text', text: 'What the ticket asks for.'}]};
    const request = blockRequest();
    const issueBody = (content: readonly unknown[]) => JSON.stringify({
        id: '10001',
        key: 'PAY-42',
        fields: {description: {type: 'doc', version: 1, content}},
    });

    // The description edit, then the property: read what the issue already
    // stores (nothing, so a 404) and write the machine-readable plan beside the
    // block.
    const created = jiraContext([
        {status: 200, body: issueBody([human])},
        {status: 200, body: '[]'},
        {status: 204, body: ''},
        {status: 404, body: ''},
        {status: 200, body: ''},
    ]);
    assert.deepEqual(
        jsonClone(await subject.handler(request, mutationContext(created.context, 'jira-block-1'))),
        {ok: true, action: 'created', storedPlan: 'written'},
    );
    assert.deepEqual(
        created.requests.map(({method}) => method),
        ['GET', 'GET', 'PUT', 'GET', 'PUT'],
    );
    const storedProperty = JSON.parse(String(created.requests[4].body)) as Record<string, unknown>;
    assert.equal(storedProperty.version, 2);
    assert.equal(storedProperty.repository, 'team/publisher');
    assert.equal(storedProperty.baseRef, 'main');
    assert.ok(storedProperty.plan);
    const written = JSON.parse(String(created.requests[2].body)) as {
        fields: {description: {content: unknown[]}};
    };
    const content = written.fields.description.content;
    assert.equal(content.length, 2);
    // The human's paragraph survives byte for byte, and the block is appended
    // after it rather than replacing the description.
    assert.deepEqual(content[0], human);
    assert.equal((content[1] as {type: string}).type, 'expand');

    // Publishing the same plan again is a no-op: the block is compared on its
    // own subtree, so Jira is not rewritten and its watchers are not notified.
    // The property is still read on this path: it was added after the block
    // existed, so an issue may carry a current block and no property at all.
    // Here it already equals what would be written, so nothing is written.
    const unchanged = jiraContext([
        {status: 200, body: issueBody(content)},
        {status: 200, body: '[]'},
        {status: 200, body: JSON.stringify({
            key: 'sprout.technical-plan',
            value: {
                version: 2,
                task: request.task,
                sourceHash: request.sourceHash,
                normalizationVersion: 1,
                repository: 'team/publisher',
                baseRef: 'main',
                plan: (request as {plan: unknown}).plan,
            },
        })},
    ]);
    assert.deepEqual(
        jsonClone(await subject.handler(request, mutationContext(unchanged.context, 'jira-block-2'))),
        {ok: true, action: 'existing', storedPlan: 'unchanged'},
    );
    assert.deepEqual(unchanged.requests.map(({method}) => method), ['GET', 'GET', 'GET']);

    // A block whose localId Jira rewrote is still recognised and replaced in
    // place rather than duplicated.
    const rewritten = [
        human,
        {...(content[1] as Record<string, unknown>), attrs: {title: 'Sprout: technical plan'}},
    ];
    const updated = jiraContext([
        {status: 200, body: issueBody(rewritten)},
        {status: 200, body: '[]'},
        {status: 204, body: ''},
        {status: 404, body: ''},
        {status: 200, body: ''},
    ]);
    assert.deepEqual(jsonClone(await subject.handler(
        blockRequest('A newer plan.'),
        mutationContext(updated.context, 'jira-block-3'),
    )), {ok: true, action: 'updated', storedPlan: 'written'});
    const replaced = (JSON.parse(String(updated.requests[2].body)) as {
        fields: {description: {content: unknown[]}};
    }).fields.description.content;
    assert.equal(replaced.length, 2);
    assert.deepEqual(replaced[0], human);
});

void test('Jira description block refuses deterministically instead of going ambiguous', async () => {
    const {descriptors} = await loadJiraPackage();
    const subject = descriptors.tools.get('upsert_jira_description_block');
    assert.ok(subject);

    const request = blockRequest('The plan.', '');
    const block = {
        type: 'expand',
        attrs: {title: 'Sprout: technical plan', localId: 'sprout-technical-plan'},
        content: [{type: 'paragraph', content: [{type: 'text', text: '[sprout:technical-plan]'}]}],
    };

    const conflict = jiraContext([{
        status: 200,
        body: JSON.stringify({
            key: 'PAY-42',
            fields: {description: {type: 'doc', version: 1, content: [block, {...block}]}},
        }),
    }, {status: 200, body: '[]'}]);
    await assert.rejects(
        async () => subject.handler(
            request,
            mutationContext(conflict.context, 'jira-block-conflict'),
        ),
        (error: unknown) => {
            assert.ok(isSproutWorkflowFailureError(error));
            assert.equal(error.workflowFailure.code, 'jira.description_block_conflict');
            assert.equal(error.workflowFailure.sideEffectState, 'none');
            return true;
        },
    );
    assert.deepEqual(conflict.requests.map(({method}) => method), ['GET', 'GET']);

    // A rejected document is a definite non-application: reporting it as
    // ambiguous would cost the run a recovery for something that plainly
    // did not happen.
    const rejected = jiraContext([
        {status: 200, body: JSON.stringify({key: 'PAY-42', fields: {}})},
        {status: 200, body: '[]'},
        {status: 400, body: JSON.stringify({errorMessages: ['INVALID_INPUT']})},
    ]);
    await assert.rejects(
        async () => subject.handler(
            request,
            mutationContext(rejected.context, 'jira-block-rejected'),
        ),
        (error: unknown) => {
            assert.ok(isSproutWorkflowFailureError(error));
            assert.equal(error.workflowFailure.code, 'jira.description_edit_refused');
            assert.equal(error.workflowFailure.sideEffectState, 'none');
            return true;
        },
    );

    const unavailable = jiraContext([
        {status: 200, body: JSON.stringify({key: 'PAY-42', fields: {}})},
        {status: 200, body: '[]'},
        {status: 503, body: ''},
    ]);
    await assert.rejects(
        async () => subject.handler(
            request,
            mutationContext(unavailable.context, 'jira-block-5xx'),
        ),
        (error: unknown) => !isSproutWorkflowFailureError(error),
    );
});

void test('Jira webhook verifies token, fans out status events and strips sensitive headers', async () => {
    const {descriptors} = await loadJiraPackage();
    const webhook = descriptors.webhooks.get('jira.webhook');
    assert.ok(webhook);
    const {context} = jiraContext([]);
    const webhookContext: SproutWebhookContext = {
        signal: context.signal,
        package: context.package,
        host: context.host,
        integration: context.integration,
    };
    const payload = {
        webhookEvent: 'jira:issue_updated',
        timestamp: Date.parse('2026-07-29T12:00:00.000Z'),
        issue: {
            id: '10001',
            key: 'PAY-42',
            fields: {
                summary: 'Ship package runtime',
                project: {id: '10', key: 'PAY', name: 'Payments'},
                status: {id: '3', name: 'Done'},
                priority: {id: '2', name: 'High'},
                labels: ['sprout'],
            },
        },
        changelog: {
            items: [{field: 'status', fromString: 'In Progress', toString: 'Done'}],
        },
    };
    const request = {
        headers: {
            'x-jira-webhook-token': 'webhook-secret',
            'x-atlassian-webhook-identifier': 'event-1',
            authorization: 'Bearer webhook-secret',
            'x-safe-header': 'safe',
        },
        body: new TextEncoder().encode(JSON.stringify(payload)),
    };

    const normalized = await webhook.verifyAndNormalize(request, webhookContext);
    assert.ok(Array.isArray(normalized));
    const events = normalized as Array<{
        type: string;
        eventId: string;
        headers: Record<string, string>;
    }>;
    assert.deepEqual(jsonClone(events.map(({type}) => type)), [
        'jira.issue.updated',
        'jira.issue.status_changed',
        'jira.issue.transitioned',
    ]);
    for (const event of events) {
        assert.equal(event.headers.authorization, undefined);
        assert.equal(event.headers['x-jira-webhook-token'], undefined);
        assert.equal(event.headers['x-safe-header'], 'safe');
        assert.equal(event.eventId, `event-1:${event.type}`);
    }
    const createdTrigger = descriptorsById(
        (await loadJiraHarness()).live.contribution.triggers,
    ).get('jira.issue.created');
    assert.ok(createdTrigger);
    assert.equal(createdTrigger.event.safeParse(events[0]).success, false);
    assert.throws(
        () => webhook.verifyAndNormalize({
            ...request,
            headers: {'x-jira-webhook-token': 'wrong'},
        }, webhookContext),
        /authentication failed/u,
    );
    assert.throws(
        () => webhook.verifyAndNormalize(request, {
            ...webhookContext,
            integration: undefined,
        }),
        /requires validated Jira package config/u,
    );
});

void test('Jira package is independently buildable', () => {
    const packageJson = JSON.parse(
        readFileSync(path.join(JIRA_PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as {scripts: Record<string, string | undefined>};
    assert.match(packageJson.scripts.build ?? '', /build-nest-package\.mjs/u);
    assert.match(packageJson.scripts.test ?? '', /tsconfig\.test\.json/u);
    assert.match(packageJson.scripts.prepack ?? '', /npm run build/u);
    assert.match(packageJson.scripts['pack:check'] ?? '', /pack-dry-run/u);
});

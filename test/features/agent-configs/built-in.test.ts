import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {
    AGENT_CONFIG_SCHEMA_VERSION,
    AgentConfigSchema,
    agentToolNames,
    agentToolPolicies,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    loadBuiltInAgents,
    loadPackageAgents,
} from '../../../src/features/agent-configs/built-in';
import {listLlmProfileNames, resolveLlmCandidates} from '../../../src/features/agent-configs/llm-profiles';

const BUILT_IN_DIR = path.resolve(__dirname, '../../../agents');
const PACKAGE_AGENT_DIRECTORIES = [
    '@sprout/calendar',
    '@sprout/confluence',
    '@sprout/jira',
    '@sprout/scm',
] as const;

function loadAllAgents(): ReturnType<typeof loadBuiltInAgents> {
    return [
        ...loadBuiltInAgents(BUILT_IN_DIR),
        ...PACKAGE_AGENT_DIRECTORIES.flatMap((packageName) => {
            const directoryName = packageName.slice('@sprout/'.length);
            const packageRoot = path.resolve('packages', directoryName);
            return loadPackageAgents(packageRoot, 'agents', packageName);
        }),
    ];
}

function makeTempDir(t: TestContext): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'built-in-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return dir;
}

void test('host and package agents load from their owning YAML directories', () => {
    const hostAgents = loadBuiltInAgents(BUILT_IN_DIR);
    assert.deepEqual(
        hostAgents.map((agent) => agent.name),
        ['assistant', 'default', 'diagnostics-master', 'workflow-master'],
    );
    const agents = loadAllAgents();
    assert.equal(agents.length, 10);
    for (const agent of agents) {
        AgentConfigSchema.parse(agent);
    }
});

void test('built-in agents have unique names', () => {
    const agents = loadAllAgents();
    const names = agents.map((a) => a.name);
    assert.equal(new Set(names).size, names.length);
});

void test('built-in agents use immutable profiles or provider candidates', () => {
    const profiles = new Set(listLlmProfileNames());
    for (const agent of loadAllAgents()) {
        assert.ok(agent.llm, `${agent.name}: built-in agent must declare an LLM selection`);
        if ('profile' in agent.llm) {
            assert.ok(profiles.has(agent.llm.profile), `${agent.name}: unknown profile ${agent.llm.profile}`);
            continue;
        }
        assert.ok(agent.llm.candidates.length > 0, `${agent.name}: candidates must not be empty`);
        for (const candidate of agent.llm.candidates) {
            assert.ok(candidate.model.length > 0, `${agent.name}: candidate model is required`);
        }
    }
});

void test('@sprout/scm/scm-master uses the registered pipeline details tool name', () => {
    const agents = loadAllAgents();
    const scmMaster = agents.find((agent) => agent.name === '@sprout/scm/scm-master');

    assert.ok(scmMaster);
    assert.ok(scmMaster.tools.includes('get_pipeline'));
    assert.equal(scmMaster.tools.includes('get_pipeline_details'), false);
});

void test('built-in agents include the assistant conversation agent', () => {
    const agents = loadAllAgents();
    const names = new Set(agents.map((a) => a.name));
    assert.ok(names.has('assistant'));
});

void test('assistant inherits medium reasoning from the super-smart Astra profile', () => {
    const assistant = loadBuiltInAgents(path.resolve('agents')).find((agent) => agent.name === 'assistant');
    assert.ok(assistant);
    assert.deepEqual(assistant.llm, {profile: 'super-smart'});
    assert.deepEqual(resolveLlmCandidates(assistant.llm), [
        {provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'medium'},
        {provider: 'claude', model: 'claude-opus-5-5'},
    ]);
});

void test('built-in agents include workflow-master for dynamic workflow authoring', () => {
    const agents = loadAllAgents();
    const workflowMaster = agents.find((a) => a.name === 'workflow-master');
    assert.ok(workflowMaster);
    assert.equal(workflowMaster.runtime.mode, 'direct');
    assert.equal(workflowMaster.runtime.limits?.maxToolIterations, 32);
    assert.deepEqual(workflowMaster.requiredIntegrations, []);
    assert.deepEqual(agentToolNames(workflowMaster.tools), [
        'search_workflow_capabilities',
        'get_workflow_capability',
        'validate_dynamic_workflow',
        'create_dynamic_workflow',
    ]);
    assert.equal(workflowMaster.tools.includes('list_workflows'), false);
    assert.equal(workflowMaster.tools.includes('get_workflow_info'), false);
    assert.equal(workflowMaster.tools.includes('ask_user'), false);
    assert.equal(workflowMaster.tools.includes('ask_user_form'), false);
    assert.equal(workflowMaster.tools.includes('run_workflow'), false);
    assert.equal(workflowMaster.tools.includes('run_dynamic_workflow'), false);
    assert.match(workflowMaster.identity.task, /owner-scoped dynamic Sprout DSL v3 workflow/u);
    assert.match(workflowMaster.identity.task, /Never launch workflows/u);
});

void test('diagnostics-master reports recovery backlog without legacy run tools', () => {
    const agents = loadAllAgents();
    const diagnostics = agents.find((agent) => agent.name === 'diagnostics-master');
    assert.ok(diagnostics);
    assert.equal(diagnostics.tools.includes('list_workflow_runs'), false);
    assert.match(diagnostics.identity.task, /aggregate count/u);
    assert.match(diagnostics.identity.task, /Run-level listing, cancellation, and recovery are not diagnostic-tool capabilities/u);
});

void test('assistant includes catalog launch and exact-run inspection tools', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.ok(assistant.tools?.includes('list_workflows'));
    assert.ok(assistant.tools?.includes('get_workflow_info'));
    assert.ok(assistant.tools?.includes('run_workflow'));
    assert.equal(assistant.tools?.includes('run_dynamic_workflow'), false);
    assert.ok(assistant.tools?.includes('get_workflow_run'));
    assert.equal(assistant.tools?.includes('list_workflow_runs'), false);
    assert.ok(assistant.tools?.includes('cancel_workflow_run'));
    assert.ok(assistant.tools?.includes('list_workflow_run_steps'));
    assert.ok(assistant.tools?.includes('get_workflow_run_step'));
    assert.ok(assistant.tools?.includes('list_workflow_run_agent_runs'));
    assert.equal(assistant.tools?.includes('get_workflow_run_trace'), false);
    assert.ok(assistant.tools?.includes('list_workflow_run_actions'));
    assert.ok(assistant.tools?.includes('list_workflow_run_tool_calls'));
    assert.ok(assistant.tools?.includes('get_workflow_run_agent_exchange'));
    assert.equal(assistant.tools?.includes('export_workflow_run_trace'), false);
    assert.ok(assistant.tools?.includes('list_schedules'));
    assert.ok(assistant.tools?.includes('get_schedule'));
    assert.ok(assistant.tools?.includes('create_schedule'));
    assert.ok(assistant.tools?.includes('delete_schedule'));
    assert.ok(assistant.tools?.includes('set_schedule_status'));
});

void test('assistant may delegate to available specialized agents', () => {
    const assistant = loadAllAgents().find((agent) => agent.name === 'assistant');
    assert.ok(assistant);
    assert.ok(agentToolNames(assistant.tools).includes('list_agents'));
    assert.ok(agentToolNames(assistant.tools).includes('delegate_run'));
    assert.ok(agentToolNames(assistant.tools).includes('list_subagent_runs'));
    assert.deepEqual(agentToolPolicies(assistant.tools), []);
});

void test('@sprout/jira/jira-master may hand a foreign domain to another master agent', () => {
    const jiraMaster = loadAllAgents().find(
        (agent) => agent.name === '@sprout/jira/jira-master',
    );
    assert.ok(jiraMaster);
    const tools = agentToolNames(jiraMaster.tools);
    assert.ok(tools.includes('list_agents'));
    assert.ok(tools.includes('delegate_run'));
    assert.match(jiraMaster.identity.task, /## Delegation/u);
    assert.match(jiraMaster.identity.task, /read-only mode/u);
});

void test('assistant exposes only the memory facade with explicit scope policy', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    for (const tool of [
        'memory_recall',
        'memory_remember',
        'memory_confirm',
        'memory_correct',
        'memory_forget',
    ]) {
        assert.ok(assistant.tools?.includes(tool), `assistant is missing ${tool}`);
    }
    for (const rawTool of [
        'memory_list_entities',
        'memory_search',
        'memory_get',
        'memory_neighbors',
        'memory_save',
        'memory_update',
        'memory_link',
    ]) {
        assert.equal(assistant.tools?.includes(rawTool), false, `assistant still exposes ${rawTool}`);
    }
    assert.equal(assistant.memory?.read, true);
    assert.equal(assistant.memory?.write, true);
    assert.equal(assistant.memory?.forget, true);
    assert.equal(assistant.memory?.maxImportance, 0.7);
    // The assistant is the one agent whose completed turns feed automatic
    // formation; everything else has to opt in the same way.
    assert.equal(assistant.memory?.formation, true);
    assert.deepEqual(assistant.memory?.preparation, {
        query: {source: 'currentMessage'},
        standing: {
            detail: 'summary',
            entities: ['OperatingRule', 'Preference', 'GlossaryTerm'],
            limit: 25,
            maxBytes: 2048,
        },
        topical: {detail: 'title', fallback: 'user', limit: 25, maxBytes: 4096},
        projection: {detail: 'title', limit: 8, maxBytes: 1024},
    });

    // An explicit allowlist, because a kind left out is invisible rather than read-only.
    // Task state has its own authority and must not be mirrored into general memory.
    const entities = assistant.memory?.entities ?? [];
    assert.ok(entities.length > 0, 'the assistant must name the kinds it may reach');
    for (const excluded of ['Task', 'TaskProfile', 'MemoryTask', 'MemoryTaskProfile']) {
        assert.equal(
            entities.includes(excluded),
            false,
            `assistant must not be offered ${excluded}`,
        );
    }
    for (const required of ['Fact', 'Note', 'Preference', 'OperatingRule', 'GlossaryTerm']) {
        assert.ok(entities.includes(required), `assistant memory needs ${required}`);
    }
    assert.doesNotMatch(assistant.identity.task, /memory_recall|Memory usage rules/u);
    assert.doesNotMatch(assistant.identity.task, /normal approval/u);
});

void test('assistant prompt keeps workflow launch acknowledgements terse', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.match(assistant.identity.task, /ends the current turn without a user-facing reply/);
    assert.match(assistant.identity.task, /Do not mention `notifyOnCompletion`/);
    assert.match(assistant.identity.task, /mode="sync"/);
    assert.match(assistant.identity.task, /first attempt whenever the user's answer depends on workflow output/u);
    assert.match(assistant.identity.task, /never expose that raw envelope to the user/);
    assert.match(assistant.identity.task, /resume you in the same conversation/);
    assert.match(assistant.identity.task, /Include the `workflowRunId` only when the user explicitly asks/);
});

void test('assistant prompt uses selective exact-run inspection tools without run listing', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.match(assistant.identity.task, /get_workflow_run.*status and output/u);
    assert.match(assistant.identity.task, /list_workflow_run_steps.*step overview/u);
    assert.match(assistant.identity.task, /get_workflow_run_step.*input\/output/u);
    assert.match(assistant.identity.task, /cancel_workflow_run.*user asks to stop an exact run/u);
});

void test('assistant prompt treats workflow completion as actionable continuation by default', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.match(assistant.identity.task, /resume you in the same conversation.*by default/);
    assert.match(assistant.identity.task, /perform the next appropriate in-scope actions/);
    assert.match(assistant.identity.task, /Do not merely announce completion/);
});

void test('assistant delegates dynamic authoring and launches the returned ref through run_workflow', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.equal(assistant.tools.includes('run_dynamic_workflow'), false);
    assert.match(
        assistant.identity.task,
        /only when the user explicitly asks to create or author a workflow, or when the task is genuinely difficult multi-step coordination/u,
    );
    assert.match(assistant.identity.task, /A routine request is not a dynamic-workflow task/u);
    assert.match(assistant.identity.task, /never ask Workflow Master to rebuild it/u);
    assert.match(assistant.identity.task, /call `list_workflows` before `list_agents`/u);
    assert.match(
        assistant.identity.task,
        /Before the first catalog launch[\s\S]+`get_workflow_info` including `assistantGuide` and `inputSchema`/u,
    );
    assert.match(assistant.identity.task, /Do not use a failed launch for contract discovery/u);
    assert.match(
        assistant.identity.task,
        /GitLab repository[\s\S]+provider path-with-namespace[\s\S]+`acme\/external\/processing-service`/u,
    );
    assert.match(assistant.identity.task, /Delegate a request that clearly belongs to an available specialized agent/u);
    assert.match(
        assistant.identity.task,
        /workflow-authoring tools[\s\S]+available only to `workflow-master`[\s\S]+preserve those instructions in the `delegate_run` prompt/u,
    );
    assert.match(assistant.identity.task, /never report the tools as unavailable/u);
    assert.match(assistant.identity.task, /call `delegate_run` with `agent="workflow-master"`/u);
    assert.match(assistant.identity.task, /returns an exact dynamic workflow `ref`/u);
    assert.match(assistant.identity.task, /Use that returned `ref` unchanged with `run_workflow`/u);
    assert.match(assistant.identity.task, /user requested authoring only/u);
});

void test('assistant selects exact personal connections without leaking selectors into authoring', () => {
    const assistant = loadAllAgents().find((agent) => agent.name === 'assistant');
    assert.ok(assistant);
    assert.match(assistant.identity.task, /display-only `connectionAlias` and opaque `connectionRef`/u);
    assert.match(
        assistant.identity.task,
        /Workflow launches key `integrationConnections` by the declared workflow alias; agent delegation keys it by provider ID/u,
    );
    assert.match(assistant.identity.task, /Never pass a personal alias or connection ref to `workflow-master`/u);
    assert.match(assistant.identity.task, /ask which alias to use/u);
    assert.match(
        assistant.identity.task,
        /Every specialized agent with required integrations needs an exact `delegate_run\.integrationConnections` mapping/u,
    );
    assert.match(assistant.identity.task, /Never launch it without that mapping, even when only one connection exists/u);
    assert.match(assistant.identity.task, /For workflows, omit `integrationConnections` when automatic resolution is unambiguous/u);
    assert.match(assistant.identity.task, /\{source:"gitlab"\}.*\{source:connectionRef\}.*`run_workflow\.integrationConnections`/u);
    assert.match(assistant.identity.task, /Preserve the declared alias when checking selected availability with `get_workflow_info`/u);
});

void test('every integration agent declares its required provider', () => {
    const agents = loadAllAgents();
    const expected = new Map<string, readonly string[]>([
        ['@sprout/calendar/calendar-master', ['google']],
        ['@sprout/confluence/confluence-master', ['confluence']],
        ['@sprout/jira/jira-master', ['jira']],
        ['@sprout/scm/scm-master', ['gitlab']],
        ['@sprout/scm/code-researcher', ['gitlab']],
        ['@sprout/scm/developer', ['gitlab']],
    ]);
    for (const [name, requiredIntegrations] of expected) {
        const agent = agents.find((candidate) => candidate.name === name);
        assert.ok(agent, `missing ${name}`);
        assert.deepEqual(agent.requiredIntegrations, requiredIntegrations);
    }
});

void test('workflow-master validates and creates dynamic DSL v3 without business execution', () => {
    const agents = loadAllAgents();
    const workflowMaster = agents.find((a) => a.name === 'workflow-master');
    assert.ok(workflowMaster);

    assert.match(workflowMaster.identity.task, /dslVersion:\s*3/);
    assert.match(workflowMaster.identity.task, /Call `validate_dynamic_workflow`/u);
    assert.match(workflowMaster.identity.task, /next authoring call, exactly once, is `create_dynamic_workflow`/u);
    assert.match(workflowMaster.identity.task, /first `valid: true`[\s\S]+next authoring call, exactly once[\s\S]+deep-equal unchanged definition/u);
    assert.match(workflowMaster.identity.task, /Creation never launches the workflow/u);
    assert.match(workflowMaster.identity.task, /Search summaries and facets[\s\S]+not sufficient authoring evidence/u);
    assert.match(workflowMaster.identity.task, /Integration descriptors are metadata only/u);
    assert.match(workflowMaster.identity.task, /Connection identity stays outside source/u);
    assert.match(workflowMaster.identity.task, /Every dynamic mutation Tool declares `approval:"inherited"`, `"normal"`, or `"critical"`/u);
    assert.match(workflowMaster.identity.task, /Package files, manifests, filesystem `agents\.include`[\s\S]+forbidden/u);
    assert.match(workflowMaster.identity.task, /child must be an inspected public catalog entrypoint/iu);
    assert.match(workflowMaster.identity.task, /`assistant` and `workflow-master` are reserved/u);
    assert.match(workflowMaster.identity.task, /Give each used agent step an LLM selection/u);
    assert.match(workflowMaster.identity.task, /Omit or set to `null` every[\s\S]+optional filter/u);
    assert.match(workflowMaster.identity.task, /\{forbidden:true\}/u);
    assert.match(workflowMaster.identity.task, /Never parse the opaque id/u);
    assert.match(workflowMaster.identity.task, /meaningful `name`, `description`, and `goal`/u);
    assert.match(workflowMaster.identity.task, /Every inline schema property has a useful `description`/u);
    assert.match(workflowMaster.identity.task, /Declaration order does not sequence steps/u);
    assert.match(workflowMaster.identity.task, /mutation uses the same direct output on success/u);
    assert.match(workflowMaster.identity.task, /Tool-free semantic transformation/u);
    assert.match(workflowMaster.identity.task, /Adaptive live interaction/u);
    assert.match(workflowMaster.identity.task, /Adaptive mutation/u);
    assert.match(workflowMaster.identity.task, /Tool descriptor supplies effect, idempotency, schemas, integrations, surfaces, and approval floor/u);
    assert.match(workflowMaster.identity.task, /non-empty unambiguous exact-id search[\s\S]+immediately inspect[\s\S]+do not search/u);
    assert.match(workflowMaster.identity.task, /Never request a whole section together[\s\S]+with the same or a descendant path/u);
    assert.match(workflowMaster.identity.task, /Fetch complete input\/output schemas/u);
    assert.match(workflowMaster.identity.task, /Workflow names and step ids must satisfy the current schema/u);
    assert.match(workflowMaster.identity.task, /Local agent definitions use `name`/u);
    assert.match(workflowMaster.identity.task, /JavaScript roots are `inputs` and `steps` plus the documented scope locals/u);
    assert.match(workflowMaster.identity.task, /writable static workspace uses `runtimePolicy\.limits\.parallelSteps:1`/u);
    assert.match(workflowMaster.identity.task, /search `uses` for the[\s\S]+required storage\/mount\/semantic-navigation traits/u);
    assert.doesNotMatch(workflowMaster.identity.task, /schemaVersion:\s*[12]/);
    assert.doesNotMatch(
        workflowMaster.identity.task,
        /run_dynamic_workflow|npm run workflow:validate|list_workflows|get_workflow_info|ask_user/u,
    );
});

void test('@sprout/calendar/calendar-master prompt names every granted calendar tool without legacy aliases', () => {
    const calendar = loadAllAgents().find((a) => a.name === '@sprout/calendar/calendar-master');
    assert.ok(calendar);

    const interactionTools = new Set(['ask_user', 'ask_user_form']);
    for (const toolName of agentToolNames(calendar.tools).filter((tool) => !interactionTools.has(tool))) {
        assert.match(calendar.identity.task, new RegExp('`' + toolName + '`'));
    }
    for (const legacyName of [
        'list_calendar_events',
        'get_calendar_event',
        'search_calendar_events',
        'create_calendar_event',
        'update_calendar_event',
        'delete_calendar_event',
        'rsvp_calendar_event',
    ]) {
        assert.doesNotMatch(calendar.identity.task, new RegExp('`' + legacyName + '`'));
    }
    assert.match(calendar.identity.task, /`startDateTime`\/`endDateTime`/);
    assert.match(calendar.identity.task, /omit unknown optional fields/i);
});

void test('specialist prompts require schema-first calls and stop unchanged deterministic retries', () => {
    const agents = loadAllAgents();
    for (const name of ['@sprout/calendar/calendar-master', '@sprout/scm/scm-master', '@sprout/jira/jira-master']) {
        const agent = agents.find((candidate) => candidate.name === name);
        assert.ok(agent, `missing ${name}`);
        assert.match(agent.identity.task, /schema/i, `${name} must defer to the current schema`);
        assert.match(agent.identity.task, /do not (?:retry|repeat).*same|do not retry.*unchanged|stop; do not retry unchanged/i,
            `${name} must stop deterministic retry loops`);
    }
});

void test('specialist prompts are channel-neutral', () => {
    const agents = loadAllAgents();
    for (const name of ['workflow-master', '@sprout/calendar/calendar-master', '@sprout/scm/scm-master', '@sprout/jira/jira-master', '@sprout/scm/developer', '@sprout/scm/code-researcher']) {
        const agent = agents.find((candidate) => candidate.name === name);
        assert.ok(agent, `missing ${name}`);
        assert.doesNotMatch(agent.identity.task, /Slack (?:mrkdwn|readability)|Telegram/i);
    }
});

void test('developer prompt rejects success without repository diff evidence', () => {
    const developer = loadAllAgents().find((a) => a.name === '@sprout/scm/developer');
    assert.ok(developer);
    assert.match(developer.identity.task, /`git status --short`/);
    assert.match(developer.identity.task, /`git diff --stat`/);
    assert.match(developer.identity.task, /clean checkout.*not a successful implementation/i);
    assert.match(developer.identity.task, /Set `success=false`/);
});

void test('developer prompt requires semantic traversal for every TypeScript task', () => {
    const developer = loadAllAgents().find((agent) => agent.name === '@sprout/scm/developer');
    assert.ok(developer);

    assert.match(developer.identity.task, /Every task whose relevant scope contains TypeScript has a mandatory semantic-navigation gate/);
    assert.match(developer.identity.task, /`rg` for initial discovery, strings, YAML, Markdown/);
    assert.match(developer.identity.task, /`get_document_symbols` on at least one relevant TypeScript file/);
    for (const operation of [
        'get_definition',
        'get_references',
        'go_to_implementation',
        'go_to_type_definition',
        'prepare_call_hierarchy',
        'get_incoming_calls',
        'get_outgoing_calls',
    ]) {
        assert.match(developer.identity.task, new RegExp('`' + operation + '`'));
    }
    assert.match(
        developer.identity.task,
        /Perform these calls yourself even when an\s+implementation packet already contains semantic evidence/,
    );
    assert.match(developer.identity.task, /Retry a failed required semantic call exactly once only when[\s\S]*language server is\s+still initializing/);
    assert.match(developer.identity.task, /remains unavailable or\s+unsuccessful, record semantic navigation as unavailable, set `success=false`/);
});

void test('built-in orchestration prompts remain within bounded context size', () => {
    const agents = loadAllAgents();
    const limits: Record<string, number> = {
        // Raised from 10_000 when the memory guidance grew: the assistant sat at 9_899
        // and had no headroom, so any added instruction hit the ceiling. This is a real
        // per-turn cost, so raise it deliberately rather than compressing guidance away.
        assistant: 11_000,
        // Raised from 12_000 to match the prompt as it actually shipped (14_331 chars).
        // The bound exists to keep per-turn context honest, so it is set snug rather
        // than generous: workflow-master is now the largest prompt in the system and the
        // next growth should be a deliberate decision, not a silent one. It is overdue a
        // trim pass.
        'workflow-master': 14_500,
        '@sprout/jira/jira-master': 5_000,
        default: 2_000,
    };
    for (const [name, maxChars] of Object.entries(limits)) {
        const agent = agents.find((candidate) => candidate.name === name);
        assert.ok(agent, `missing ${name}`);
        assert.ok(agent.identity.task.length <= maxChars, `${name} prompt exceeds ${maxChars} characters`);
    }
});

void test('assistant prompt explains workflow event schedule input mapping', () => {
    const agents = loadAllAgents();
    const assistant = agents.find((a) => a.name === 'assistant');
    assert.ok(assistant);
    assert.match(assistant.identity.task, /For `workflow_event` schedules that launch a workflow/);
    assert.match(assistant.identity.task, /payload\.output\.analysisReport/);
    assert.match(assistant.identity.task, /Never put placeholders such as `\$\{inputs\.analysisReport}`/);
});

void test('developer is the built-in agent protected from duplicate delegate runs', () => {
    const agents = loadAllAgents();
    const developer = agents.find((a) => a.name === '@sprout/scm/developer');
    const scm = agents.find((a) => a.name === '@sprout/scm/scm-master');
    assert.ok(developer);
    assert.ok(scm);
    assert.equal(developer.delegation?.dedupePerParentRun, true);
    assert.equal(scm.delegation?.dedupePerParentRun, undefined);
});

void test('developer uses the isolated agent runtime', () => {
    const agents = loadAllAgents();
    const developer = agents.find((a) => a.name === '@sprout/scm/developer');
    assert.ok(developer);
    assert.equal(developer.runtime.mode, 'agent');
    if (developer.runtime.mode === 'agent') {
        assert.equal(developer.runtime.cwd, '/workspace');
        assert.equal(developer.runtime.mcplsEnabled, false);
        assert.deepEqual(developer.runtime.mounts, []);
    }
});

void test('built-in agents do not include the legacy code-reviewer agent', () => {
    const agents = loadAllAgents();
    const names = new Set(agents.map((a) => a.name));
    assert.equal(names.has('code-reviewer'), false);
});

void test('loadBuiltInAgents resolves task from paired .md when YAML omits it', () => {
    const agents = loadAllAgents();
    const chat = agents.find((a) => a.name === 'assistant');
    assert.ok(chat);
    assert.ok(chat.identity.task.length > 100, 'expected substantial prompt from .md');
});

void test('loadBuiltInAgents accepts inline task in YAML when present', (t) => {
    const tmp = makeTempDir(t);
    fs.writeFileSync(path.join(tmp, 'tiny.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: tiny
identity:
  description: tiny
  task: do tiny things
llm: { profile: balanced }
runtime: { mode: direct }
`);
    const agents = loadBuiltInAgents(tmp);
    assert.equal(agents.length, 1);
    assert.equal(agents[0].identity.task, 'do tiny things');
});

void test('loadBuiltInAgents ignores orphan prompt files without YAML specs', (t) => {
    const tmp = makeTempDir(t);
    fs.writeFileSync(path.join(tmp, 'active.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: active
identity:
  description: active
  task: do active things
llm: { profile: balanced }
runtime: { mode: direct }
`);
    fs.writeFileSync(path.join(tmp, 'manager.md'), 'orphan manager prompt');

    const agents = loadBuiltInAgents(tmp);
    assert.deepEqual(agents.map((a) => a.name), ['active']);
});

void test('loadBuiltInAgents throws when prompt is missing entirely', (t) => {
    const tmp = makeTempDir(t);
    fs.writeFileSync(path.join(tmp, 'broken.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: broken
identity: { description: x }
llm: { profile: balanced }
runtime: { mode: direct }
`);
    assert.throws(() => loadBuiltInAgents(tmp), /missing prompt/);
});

void test('loadBuiltInAgents surfaces YAML schema errors with file context', (t) => {
    const tmp = makeTempDir(t);
    fs.writeFileSync(path.join(tmp, 'bad.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: Bad Name
identity: { description: x, task: y }
llm: { profile: balanced }
runtime: { mode: direct }
`);
    assert.throws(() => loadBuiltInAgents(tmp), /bad\.yaml/);
});

void test('host loader rejects package-qualified agent names', (t) => {
    const tmp = makeTempDir(t);
    fs.writeFileSync(path.join(tmp, 'owned.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: "@sprout/jira/jira-master"
identity: { description: x, task: y }
llm: { profile: balanced }
runtime: { mode: direct }
`);
    assert.throws(() => loadBuiltInAgents(tmp), /Host agent owned\.yaml/u);
});

void test('package loader rejects an agent owned by another package', (t) => {
    const tmp = makeTempDir(t);
    const directory = path.join(tmp, 'agents');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'owned.yaml'), `
schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}
name: "@sprout/scm/scm-master"
identity: { description: x, task: y }
llm: { profile: balanced }
runtime: { mode: direct }
`);
    assert.throws(
        () => loadPackageAgents(tmp, 'agents', '@sprout/jira'),
        /must use a name prefixed with "@sprout\/jira\/"/u,
    );
});

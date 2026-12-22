import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {
    EvalWorkflowEvidenceRequestSchema,
    EvalWorkflowEvidenceResponseSchema,
    type EvalWorkflowEvidenceResponse,
} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import type {EvalWorkflowDiagnostics} from '../overlay/src/eval/eval-workflow-diagnostics.schemas';

const ROOT = path.resolve(__dirname, '../../..');
const OVERLAY = path.join(ROOT, 'test/eval/overlay/src/eval');
const RUN = '6e217608-9252-455a-931e-69ba2ec93ac5';
const CHILD = 'e0c49038-eb63-41b8-83c9-9c47200e4158';
const USER = 'eval:workflow:principal';
const TEAM = 'eval:team:isolated';
const NOW = new Date('2026-09-15T18:00:00Z');

type Resolver = (request: string, parent: NodeModule | undefined, isMain: boolean, options?: {paths?: string[]}) => string;
type Budget = {value(value: unknown, label: string): unknown; project(value: unknown, fields: string[], label: string): unknown};
type Service = {
    collect(request: unknown): Promise<EvalWorkflowEvidenceResponse>;
    captureDiagnostics(request: unknown, phase: 'before_cleanup' | 'terminal'): Promise<void>;
    getDiagnostics(request: unknown): Promise<EvalWorkflowDiagnostics>;
    collectStep(request: unknown, row: unknown, snapshot: unknown, evidence: EvalWorkflowEvidenceResponse, budget: Budget): Promise<void>;
    collectAgents(run: unknown, runs: ReadonlyMap<string, unknown>, rows: ReadonlyMap<number, unknown>, teamId: string, evidence: EvalWorkflowEvidenceResponse, budget: Budget): Promise<void>;
};
let EvidenceService: new (...args: unknown[]) => Service;
let EvidenceBudget: new (evidence: EvalWorkflowEvidenceResponse) => Budget;
let restore: Resolver;

before(() => {
    const loader = Module as typeof Module & {_resolveFilename: Resolver};
    restore = loader._resolveFilename;
    loader._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY}${path.sep}`)) {
            for (const source of ['features', 'platform', 'shared']) {
                const prefix = `../${source}/`;
                if (request.startsWith(prefix)) return restore(path.join(ROOT, 'src', source, request.slice(prefix.length)), parent, isMain, options);
            }
        }
        return restore(request, parent, isMain, options);
    };
    const loaded = require(path.join(OVERLAY, 'eval-workflow-evidence.service.ts')) as {
        EvalWorkflowEvidenceService: typeof EvidenceService; EvidenceBudget: typeof EvidenceBudget;
    };
    EvidenceService = loaded.EvalWorkflowEvidenceService;
    EvidenceBudget = loaded.EvidenceBudget;
});
after(() => { (Module as typeof Module & {_resolveFilename: Resolver})._resolveFilename = restore; });

function emptyEvidence(): EvalWorkflowEvidenceResponse {
    return {rootRunId: RUN, complete: true, truncated: false, missing: [], runs: [], agents: [],
        modelDecisions: [], steps: [], workspaces: [], memory: {entries: [], truncated: false}};
}
function request(extra: Record<string, unknown> = {}) {
    return EvalWorkflowEvidenceRequestSchema.parse({runId: RUN, userId: USER, teamId: TEAM, ...extra});
}
function step(extra: Record<string, unknown> = {}) {
    return {id: 8, workflowRunId: CHILD, workflowName: 'implement-change@scope', stepId: 'author',
        stepType: 'agent', attempt: 1, status: 'completed', startedAt: NOW, finishedAt: NOW, ...extra};
}

void test('workflow evidence requires isolated principals and disallows raw prompt/credential selectors', () => {
    assert.throws(() => request({teamId: 'eval'}));
    for (const field of ['prompt', 'nested.credentials', 'constructor', '__proto__.value']) {
        assert.throws(() => request({steps: [{workflowName: 'develop', stepId: 'author', inputFields: [field]}]}));
    }
    assert.deepEqual(request({workspace: {workflowNames: ['develop', 'patch'], stepId: 'checkout-ready'}}).workspace?.workflowNames, ['develop', 'patch']);
});

void test('projection redacts credentials and exposes truncation instead of silently claiming complete evidence', () => {
    const evidence = emptyEvidence();
    const budget = new EvidenceBudget(evidence);
    assert.deepEqual(budget.project({memoryContext: 'Authorization: Bearer glpat-privatecanary', password: 'secret'}, ['memoryContext'], 'context'),
        {memoryContext: 'Authorization: Bearer [REDACTED]'});
    assert.equal(budget.value('x'.repeat(32769), 'large'), null);
    assert.equal(evidence.complete, false);
    assert.equal(evidence.truncated, true);
    assert.ok(evidence.missing.includes('payload_limit:large'));
});

function recoveryMetadata() {
    return {toolExecution: {state: 'recovery_required',
        actionRef: {actionSetId: CHILD, actionId: 'invoke', toolId: 'memory_remember', requestDigest: `sha256:${'a'.repeat(64)}`},
        failure: null, recovery: {authoritativeLookup: 'Authorization: Bearer glpat-privatecanary'}}};
}

void test('unselected recovery steps retain validated redacted execution and errors without payloads', async () => {
    const evidence = emptyEvidence();
    const service = new EvidenceService({}, {}, {getPayloadForStep: async () => {throw new Error('payload must not be read');}}, {});
    await service.collectStep(request(), step({stepType: 'tool', stepId: 'publish', metadataJson: JSON.stringify(recoveryMetadata()),
        error: 'Authorization: Bearer glpat-privatecanary'}),
    {definitions: [{name: 'implement-change', graph: {nodes: [{id: 'publish', definition: {tool: 'gitlab_post_comment'}}]}}]},
    evidence, new EvidenceBudget(evidence));
    assert.equal(evidence.steps[0]?.outcome, 'recovery_required');
    assert.equal(evidence.steps[0]?.execution?.actionRef?.actionSetId, CHILD);
    assert.equal(evidence.steps[0]?.input, null);
    assert.equal(evidence.steps[0]?.output, null);
    assert.equal(JSON.stringify(evidence).includes('glpat-privatecanary'), false);
    EvalWorkflowEvidenceResponseSchema.parse(evidence);
});

void test('redaction expansion truncates diagnostic text while preserving execution identity', async () => {
    const evidence = emptyEvidence();
    const service = new EvidenceService({}, {}, {getPayloadForStep: async () => {throw new Error('payload must not be read');}}, {});
    const snapshot = {definitions: [{name: 'implement-change', graph: {nodes: [{id: 'publish', definition: {tool: 'gitlab_post_comment'}}]}}]};
    for (const toolExecution of [
        {...recoveryMetadata().toolExecution, recovery: {authoritativeLookup: 'password=a '.repeat(350)}},
        {...recoveryMetadata().toolExecution, state: 'not_applied', recovery: null,
            failure: {code: 'failure', message: 'password=a '.repeat(130)}},
    ]) {
        await service.collectStep(request(), step({stepType: 'tool', stepId: 'publish', metadataJson: JSON.stringify({toolExecution})}),
            snapshot, evidence, new EvidenceBudget(evidence));
    }
    assert.equal(evidence.steps.length, 2);
    assert.equal(evidence.steps[0]?.execution?.actionRef?.actionSetId, CHILD);
    assert.ok((evidence.steps[0]?.execution?.recovery?.authoritativeLookup?.length ?? 0) <= 4096);
    assert.equal(evidence.steps[1]?.execution?.actionRef?.actionSetId, CHILD);
    assert.ok((evidence.steps[1]?.execution?.failure?.message.length ?? 0) <= 1500);
    assert.equal(evidence.truncated, true);
    assert.equal(JSON.stringify(evidence).includes('password=a'), false);
    EvalWorkflowEvidenceResponseSchema.parse(evidence);
});

function diagnosticFixture() {
    const runs = new Map([RUN, CHILD].map((id) => [id, {
        id, scope: 'team', direction: TEAM, createdByUserId: USER, workflowName: id === RUN ? 'develop' : 'patch',
        status: id === RUN ? 'waiting' : 'failed', startedAt: NOW, finishedAt: id === RUN ? null : NOW,
        error: id === RUN ? null : 'Authorization: Bearer glpat-privatecanary', executableSnapshotJson: 'unavailable',
    }]));
    const rows = [step({workflowRunId: RUN, workflowName: 'develop', stepId: 'remember', stepType: 'tool',
        metadataJson: JSON.stringify(recoveryMetadata())}), step({id: 9, status: 'failed', error: 'child failure', metadataJson: '{}'})];
    let teamId = TEAM;
    const database = {getRepository: (entity: {name: string}) => {
        if (entity.name === 'UserEntity') return {findOneBy: async () => ({teamId})};
        if (entity.name === 'WorkflowRunEntity') return {findOneBy: async ({id}: {id: string}) => runs.get(id) ?? null};
        if (entity.name === 'WorkflowRunRelationEntity') return {find: async ({where}: {where: {parentWorkflowRunId: string}}) =>
            where.parentWorkflowRunId === RUN ? [{childWorkflowRunId: CHILD}] : []};
        if (entity.name === 'WorkflowStepStateEntity') return {find: async ({where}: {where: {workflowRunId: string}}) =>
            rows.filter(row => row.workflowRunId === where.workflowRunId)};
        throw new Error(`Unexpected diagnostic read: ${entity.name}`);
    }};
    return {service: new EvidenceService(database, {}, {}, {}), runs, rows, setTeam: (value: string) => {teamId = value;}};
}

void test('failure diagnostics survive cleanup without selectors or executable snapshots and recheck cache ownership', async () => {
    const fixture = diagnosticFixture();
    const diagnosticRequest = {runId: RUN, userId: USER};
    await fixture.service.captureDiagnostics(diagnosticRequest, 'before_cleanup');
    const root = fixture.runs.get(RUN);
    assert.ok(root);
    root.status = 'cancelled';
    const snapshot = await fixture.service.getDiagnostics(diagnosticRequest);
    assert.equal(snapshot.phase, 'before_cleanup');
    assert.equal(snapshot.runs[0]?.status, 'waiting');
    assert.equal(snapshot.runs[1]?.status, 'failed');
    assert.equal(snapshot.steps.length, 2);
    assert.equal(snapshot.steps[0]?.outcome, 'recovery_required');
    assert.equal(snapshot.complete, true);
    assert.equal(JSON.stringify(snapshot).includes('glpat-privatecanary'), false);
    await fixture.service.captureDiagnostics(diagnosticRequest, 'terminal');
    assert.equal((await fixture.service.getDiagnostics(diagnosticRequest)).phase, 'before_cleanup');
    fixture.setTeam('eval:team:foreign');
    await assert.rejects(fixture.service.getDiagnostics(diagnosticRequest), /inaccessible/);
    fixture.setTeam(TEAM);
    const child = fixture.runs.get(CHILD);
    assert.ok(child);
    child.createdByUserId = 'eval:workflow:foreign';
    await assert.rejects(fixture.service.getDiagnostics(diagnosticRequest), /inaccessible/);
});

void test('diagnostics enforce row and serialized-byte bounds and mark omitted data', async () => {
    const fixture = diagnosticFixture();
    fixture.rows.splice(0, fixture.rows.length, ...Array.from({length: 180}, (_, index) => step({
        id: index + 1, status: 'failed', error: 'x'.repeat(3000), metadataJson: '{}',
    })));
    const snapshot = await fixture.service.getDiagnostics({runId: RUN, userId: USER});
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.truncated, true);
    assert.ok(snapshot.missing.includes('diagnostics_byte_limit'));
    assert.ok(snapshot.steps.length <= 128);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 32 * 1024);
});

void test('diagnostic capture has a short cap and preserves an explicit missing marker', async () => {
    const fixture = diagnosticFixture();
    const service = fixture.service as Service & {diagnostics: {database: {getRepository(entity: {name: string}): unknown}}};
    const database = service.diagnostics.database;
    const original = database.getRepository.bind(database);
    let stalled = true;
    database.getRepository = (entity) => entity.name === 'UserEntity' && stalled
        ? {findOneBy: () => new Promise<never>(() => undefined)} : original(entity);
    await service.captureDiagnostics({runId: RUN, userId: USER}, 'before_cleanup');
    stalled = false;
    const snapshot = await service.getDiagnostics({runId: RUN, userId: USER});
    assert.equal(snapshot.complete, false);
    assert.deepEqual(snapshot.missing, ['diagnostics_capture_timeout']);
});

void test('evidence refuses foreign team before reading any run or memory', async () => {
    let reads = 0;
    const service = new EvidenceService({getRepository: () => ({findOneBy: async () => { reads += 1; return {teamId: 'eval:team:foreign'}; }})}, {}, {}, {});
    await assert.rejects(service.collect(request()), /does not own this team/u);
    assert.equal(reads, 1);
});

void test('evidence follows persisted descendants and rejects foreign ownership even when snapshots are unavailable', async () => {
    const database = {getRepository: (entity: {name: string}) => {
        if (entity.name === 'UserEntity') return {findOneBy: async () => ({teamId: TEAM})};
        if (entity.name === 'WorkflowRunRelationEntity') return {find: async ({where}: {where: {parentWorkflowRunId: string}}) =>
            where.parentWorkflowRunId === RUN ? [{childWorkflowRunId: CHILD}] : []};
        return {findOneBy: async ({id}: {id: string}) => ({id, scope: 'team', direction: TEAM,
            createdByUserId: id === RUN ? USER : 'eval:workflow:foreign', workflowName: 'develop',
            status: 'completed', startedAt: NOW, finishedAt: NOW, executableSnapshotJson: '{}'})};
    }};
    const service = new EvidenceService(database, {}, {}, {});
    await assert.rejects(service.collect(request()), /inaccessible run/u);
});

void test('memory graph readback uses production workflow policy and preserves a read failure as missing evidence', async () => {
    const seen: unknown[] = [];
    const database = {getRepository: (entity: {name: string}) => {
        if (entity.name === 'UserEntity') return {findOneBy: async () => ({teamId: TEAM})};
        if (entity.name === 'WorkflowRunRelationEntity') return {find: async () => []};
        if (entity.name === 'RunEntity') return {find: async () => []};
        return {findOneBy: async () => ({id: RUN, scope: 'team', direction: TEAM,
            createdByUserId: USER, workflowName: 'develop', status: 'completed', startedAt: NOW,
            finishedAt: NOW, executableSnapshotJson: '{}'})};
    }};
    const service = new EvidenceService(database, {listForWorkflow: async (...args: unknown[]) => { seen.push(args); throw new Error('private-failure'); }}, {}, {memorySearchMaxResults: 20});
    const result = await service.collect(request({memoryEntities: ['CodebaseKnowledge']}));
    assert.equal(result.complete, false);
    assert.ok(result.missing.includes('memory_unavailable:CodebaseKnowledge'));
    assert.equal(JSON.stringify(result).includes('private-failure'), false);
    assert.equal(seen.length, 1);
    assert.match(JSON.stringify(seen[0]), /eval:team:isolated/u);
});

void test('author memory input is captured from an actual nested scoped step without dumping the task or prompt', async () => {
    const evidence = emptyEvidence();
    const service = new EvidenceService({}, {}, {getPayloadForStep: async () => ({value: {memoryContext: 'known repository constraint', task: {secret: 'not returned'}}})}, {});
    await service.collectStep(request(), step(), {definitions: [{name: 'implement-change', graph: {nodes: [{id: 'author', definition: {agent: 'change-author', with: {memoryContext: '${inputs.memoryContext}'}}}]}}]}, evidence, new EvidenceBudget(evidence));
    assert.equal(evidence.steps.length, 1);
    assert.equal(evidence.steps[0]?.workflowName, 'implement-change');
    assert.equal(evidence.steps[0]?.stateScope, 'implement-change@scope');
    assert.deepEqual(evidence.steps[0]?.input, {memoryContext: 'known repository constraint'});
    assert.equal(JSON.stringify(evidence).includes('not returned'), false);
});

void test('required projected fields fail closed when a completed step omitted them', async () => {
    const evidence = emptyEvidence();
    const service = new EvidenceService({}, {}, {getPayloadForStep: async () => ({value: {reason: 'captured'}})}, {});
    const selected = request({steps: [{workflowName: 'develop', stepId: 'policy', outputFields: ['mode'], required: true}]});
    await service.collectStep(selected, step({workflowName: 'develop', stepId: 'policy', stepType: 'value'}),
        {definitions: [{name: 'develop', graph: {nodes: [{id: 'policy', definition: {value: {}}}]}}]}, evidence, new EvidenceBudget(evidence));
    assert.ok(evidence.missing.includes('required_output_missing:8:mode'));
    assert.equal(evidence.complete, false);
});

void test('workspace evidence preserves child ownership and ordering, and rejects a forged owner', async () => {
    const evidence = emptyEvidence();
    let owner = CHILD;
    const service = new EvidenceService({}, {}, {getPayloadForStep: async () => ({value: {
        storage: {name: 'scm-workspace', owner: {kind: 'workflow', id: owner}, unrelated: 'removed'}, path: '.',
        meta: {observation: {headSha: 'a'.repeat(40)}},
    }})}, {});
    const selected = request({workspace: {workflowNames: ['develop', 'patch'], stepId: 'checkout-ready'}});
    const snapshot = {definitions: [{name: 'patch', graph: {nodes: [{id: 'checkout-ready', definition: {workflow: 'prepare-scm-workspace'}}]}}]};
    const row = step({workflowName: 'patch', stepId: 'checkout-ready', stepType: 'workflow'});
    await service.collectStep(selected, row, snapshot, evidence, new EvidenceBudget(evidence));
    assert.equal(evidence.workspaces[0]?.workflowRunId, CHILD);
    assert.equal(evidence.workspaces[0]?.finishedAt, NOW.toISOString());
    assert.deepEqual(evidence.workspaces[0]?.observation, {headSha: 'a'.repeat(40)});
    owner = RUN;
    await service.collectStep(selected, {...row, id: 9}, snapshot, evidence, new EvidenceBudget(evidence));
    assert.ok(evidence.missing.includes('workspace_owner_mismatch:9'));
    assert.equal(evidence.workspaces.length, 1);
    assert.equal(EvalWorkflowEvidenceResponseSchema.safeParse(evidence).success, true);
});

void test('model evidence joins actual attempt to immutable decision and removes credential material', async () => {
    const evidence = emptyEvidence();
    const service = new EvidenceService({getRepository: () => ({find: async () => [{
        id: 11, principalUserId: USER, teamId: TEAM, workflowRunId: CHILD, workflowStepAttemptId: 8, agent: 'change-author',
        provider: 'openai', model: 'model-x', reasoningEffort: 'high', mode: 'agent', status: 'completed',
        inputTokens: 10, cachedInputTokens: 2, outputTokens: 3,
    }]})}, {}, {}, {});
    const run = {id: CHILD, scope: 'team', createdByUserId: USER};
    const snapshot = {
        definitions: [{name: 'implement-change', graph: {nodes: [{id: 'author', definition: {agent: 'change-author', llm: {profile: 'smart'}}}]}}],
        modelDecisions: [{workflowName: 'implement-change', stepId: 'author', agentName: 'change-author', provider: 'openai',
            model: 'model-x', reasoningEffort: 'high', runtimeMode: 'agent', independenceGroupId: null,
            agentConfigDigest: 'sha256:abc', credential: {secret: 'never emit'}}],
    };
    await service.collectAgents(run, new Map([[CHILD, {run, snapshot, steps: [step()]}]]),
        new Map([[8, step()]]), TEAM, evidence, new EvidenceBudget(evidence));
    assert.equal(evidence.agents[0]?.stepId, 'author');
    assert.equal(evidence.modelDecisions[0]?.profile, 'smart');
    assert.equal(JSON.stringify(evidence).includes('never emit'), false);
});

function rootTrace(overrides: Record<string, unknown> = {}) {
    return {id: 11, principalUserId: USER, teamId: TEAM, workflowRunId: RUN,
        workflowName: 'implement-change', workflowNodeId: 'author', workflowStepAttemptId: 8,
        agent: 'change-author', provider: 'codex', model: 'child-model', reasoningEffort: 'high', mode: 'agent',
        status: 'completed', inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, ...overrides};
}

function capturedAgentRun(id: string, model: string) {
    return {
        run: {id, scope: 'team', direction: TEAM, createdByUserId: USER}, steps: id === CHILD ? [step()] : [],
        snapshot: {
            definitions: [{name: 'implement-change', graph: {nodes: [{id: 'author', definition: {agent: 'change-author', llm: {profile: 'smart'}}}]}}],
            modelDecisions: [{workflowName: 'implement-change', stepId: 'author', agentName: 'change-author',
                provider: 'openai', model, reasoningEffort: 'high', runtimeMode: 'agent',
                independenceGroupId: null, agentConfigDigest: 'sha256:abc'}],
        },
    };
}

void test('root-linked actual agent traces join child attempt FK and use the child immutable snapshot', async () => {
    const evidence = emptyEvidence();
    const root = capturedAgentRun(RUN, 'stale-root-model');
    const child = capturedAgentRun(CHILD, 'child-model');
    const runs = new Map([[RUN, root], [CHILD, child]]);
    const queried: string[] = [];
    const service = new EvidenceService({getRepository: () => ({find: async ({where}: {where: {workflowRunId: string}}) => {
        queried.push(where.workflowRunId);
        return where.workflowRunId === RUN ? [rootTrace()] : [];
    }})}, {}, {}, {});
    const budget = new EvidenceBudget(evidence);
    for (const {run} of runs.values()) {
        await service.collectAgents(run, runs, new Map([[8, step()]]), TEAM, evidence, budget);
    }
    await service.collectStep(request(), step(), child.snapshot, evidence, budget);
    assert.deepEqual(queried, [RUN, CHILD]);
    assert.equal(evidence.agents.length, 1);
    assert.equal(evidence.agents[0]?.traceWorkflowRunId, RUN);
    assert.equal(evidence.agents[0]?.workflowRunId, CHILD);
    assert.equal(evidence.agents[0]?.stateScope, 'implement-change@scope');
    assert.equal(evidence.modelDecisions[0]?.workflowRunId, CHILD);
    assert.equal(evidence.modelDecisions[0]?.model, 'child-model');
    assert.equal(evidence.steps[0]?.workflowRunId, CHILD);
    assert.equal(evidence.steps[0]?.stepAttemptId, 8);
    assert.deepEqual(evidence.missing, []);
});

void test('agent attempt join rejects a sibling trace and cannot use workflow names as a missing-FK fallback', async () => {
    const sibling = '579847e6-4584-4a4c-94a1-4747d2052fb7';
    const root = capturedAgentRun(RUN, 'root-model');
    const child = capturedAgentRun(CHILD, 'child-model');
    const other = capturedAgentRun(sibling, 'sibling-model');
    const runs = new Map([[RUN, root], [CHILD, child], [sibling, other]]);
    let actual = rootTrace({workflowRunId: sibling});
    const service = new EvidenceService({getRepository: () => ({find: async () => [actual]})}, {}, {}, {});
    const evidence = emptyEvidence();
    await assert.rejects(service.collectAgents(other.run, runs, new Map([[8, step()]]), TEAM,
        evidence, new EvidenceBudget(evidence)), /root or owning workflow/);
    actual = rootTrace({workflowStepAttemptId: 999});
    await service.collectAgents(root.run, runs, new Map([[8, step()]]), TEAM, evidence, new EvidenceBudget(evidence));
    assert.equal(evidence.agents[0]?.workflowName, null);
    assert.equal(evidence.agents[0]?.workflowRunId, RUN);
    assert.equal(evidence.modelDecisions.length, 0);
    assert.ok(evidence.missing.includes('agent_step_missing:11'));
});

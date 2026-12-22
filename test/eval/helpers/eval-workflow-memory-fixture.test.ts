import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {DEVELOPMENT_ENTITIES} from '../../../packages/core/src/entities/development-entities';
import {SCM_REPOSITORY_ENTITY} from '../../../packages/scm/src/entities/scm-repository.entity';
import {CODEBASE_KNOWLEDGE_ENTITY} from '../../../packages/scm/src/entities/codebase-knowledge.entity';
import {DEFAULT_MEMORY_CANDIDATE_MAX_COUNT} from '../../../src/features/memory/memory-candidate-compiler';
import {MemoryRecallInputSchema, MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {createHarness} from '../../features/memory/memory-harness';
import {parseEvalCase} from '../runner/case-schema';
import {
    EvalWorkflowMemoryFixtureRequestSchema,
    EvalWorkflowMemorySeedSchema,
    type EvalWorkflowMemoryFixtureResponse,
} from '../overlay/src/eval/eval-workflow-memory-fixture.schemas';
import type {EvalWorkflowEvidenceResponse} from '../overlay/src/eval/eval-workflow-evidence.schemas';

const ROOT = path.resolve(__dirname, '../../..');
const OVERLAY = path.join(ROOT, 'test/eval/overlay/src/eval');
const RUN = 'd42c97b9-3f8b-4125-a53e-22080c57d924';
const USER = 'eval:memory:fixture-user';
const TEAM = 'eval:team:memory-fixture';
const NOW = '2026-09-16T00:00:00.000Z';
type Resolver = (request: string, parent: NodeModule | undefined, isMain: boolean, options?: {paths?: string[]}) => string;
type Fixture = {provision(request: unknown): Promise<EvalWorkflowMemoryFixtureResponse>};
type Evidence = {collect(request: unknown): Promise<EvalWorkflowEvidenceResponse>};
let FixtureService: new (...args: unknown[]) => Fixture;
let EvidenceService: new (...args: unknown[]) => Evidence;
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
    FixtureService = (require(path.join(OVERLAY, 'eval-workflow-memory-fixture.service.ts')) as {EvalWorkflowMemoryFixtureService: typeof FixtureService}).EvalWorkflowMemoryFixtureService;
    EvidenceService = (require(path.join(OVERLAY, 'eval-workflow-evidence.service.ts')) as {EvalWorkflowEvidenceService: typeof EvidenceService}).EvalWorkflowEvidenceService;
});
after(() => { (Module as typeof Module & {_resolveFilename: Resolver})._resolveFilename = restore; });

function seed() {
    return {
        candidates: [{ref: 'rule', entity: 'ProjectRule', data: {
            provider: 'gitlab', repository: 'eval/project', ruleKey: 'test-every-result',
            text: 'Test every Result arm.', rationale: 'Keep error handling explicit.', source: 'human', active: true,
        }}, {ref: 'finding', entity: 'ReviewFinding', data: {
            fingerprint: 'a'.repeat(64), provider: 'gitlab', repository: 'eval/project', changeNumber: 7,
            headSha: 'b'.repeat(40), domain: 'tests', severity: 'major', disposition: 'raised',
            title: 'Missing error coverage', summary: 'The failure Result arm needs a focused test.',
            path: 'test/result.test.ts', occurrences: 1, firstSeenAt: NOW, lastSeenAt: NOW,
        }}],
    };
}
function request() {
    return EvalWorkflowMemoryFixtureRequestSchema.parse({runId: RUN, userId: USER, teamId: TEAM, seed: seed()});
}
function principalServices() {
    return [{findByUserId: async () => null,
        getOrCreateCanonical: async (_userId: string, _profile: unknown, teamId: string) => ({teamId})},
    {ensureSystemTeam: async () => undefined},
    {getRepository: () => ({findOne: async () => null})}] as const;
}

void test('memory fixture schema admits bounded candidate batches and excludes authority/provenance fields', () => {
    assert.equal(DEFAULT_MEMORY_CANDIDATE_MAX_COUNT, 5);
    assert.equal(request().seed.candidates.length, 2);
    assert.throws(() => EvalWorkflowMemoryFixtureRequestSchema.parse({...request(), teamId: 'production'}));
    assert.throws(() => EvalWorkflowMemoryFixtureRequestSchema.parse({...request(), userId: 'production-user'}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({...seed(), intent: {trustTier: 'authoritative'}}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: [{...seed().candidates[0], system: {sourceKind: 'human_explicit'}}]}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: Array.from({length: 6}, (_, index) => ({...seed().candidates[0], ref: `r${index}`}))}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: [seed().candidates[0], seed().candidates[0]]}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: [{...seed().candidates[0],
        relations: [{relation: 'relatesTo', direction: 'out', target: {entity: 'ProjectRule', id: 'foreign'}}]}]}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: [{...seed().candidates[0],
        relations: [{relation: 'relatesTo', direction: 'out', target: {candidateRef: 'missing'}}]}]}));
    assert.throws(() => EvalWorkflowMemorySeedSchema.parse({candidates: [{ref: 'x', entity: 'Task', data: {text: 'x'.repeat(32769)}}]}));
});

void test('memory fixture rejects a foreign team and a principal that already started a workflow before writing', async () => {
    let writes = 0;
    let provisions = 0;
    const memory = {rememberForWorkflow: async () => {writes += 1; throw new Error('must not write');}};
    const [users, teams, database] = principalServices();
    const foreign = new FixtureService(memory, {...users, findByUserId: async () => ({teamId: 'eval:team:other'})}, teams, database);
    await assert.rejects(foreign.provision(request()), /does not own/);
    const launched = new FixtureService(memory, users, {ensureSystemTeam: async () => {provisions += 1;}},
        {getRepository: () => ({findOne: async () => ({id: RUN})})});
    await assert.rejects(launched.provision(request()), /before.*starts a workflow/);
    assert.equal(writes, 0);
    assert.equal(provisions, 0);
});

void test('memory fixture writes through real MemoryService, replays idempotently, and collector reads the persisted team graph', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const fixture = new FixtureService(harness.memory, ...principalServices());
        const first = await fixture.provision(request());
        const replay = await fixture.provision(request());
        assert.deepEqual(replay.entries.map(({id}) => id), first.entries.map(({id}) => id));
        assert.deepEqual(replay.entries, first.entries);
        const changed = request();
        changed.seed.candidates[0]!.data.text = 'A different fixture batch.';
        await assert.rejects(fixture.provision(changed), /different request/);
        assert.equal(first.entries.length, 2);
        assert.equal('data' in first.entries[0]!, false);
        const database = {getRepository: (entity: {name: string}) => {
            if (entity.name === 'UserEntity') return {findOneBy: async () => ({teamId: TEAM})};
            if (entity.name === 'RunEntity' || entity.name === 'WorkflowRunRelationEntity') return {find: async () => []};
            return {findOneBy: async () => ({id: RUN, scope: 'team', direction: TEAM, createdByUserId: USER,
                workflowName: 'sample', status: 'completed', startedAt: new Date(NOW), finishedAt: new Date(NOW), executableSnapshotJson: '{}'})};
        }};
        const collector = new EvidenceService(database, harness.memory, {}, harness.config);
        const evidence = await collector.collect({runId: RUN, userId: USER, teamId: TEAM,
            memoryEntities: ['ProjectRule', 'ReviewFinding']});
        assert.equal(evidence.memory.entries.length, 2);
        assert.deepEqual(new Set(evidence.memory.entries.map(({id}) => id)), new Set(first.entries.map(({id}) => id)));
        const rule = evidence.memory.entries.find(({entity}) => entity === 'ProjectRule');
        assert.ok(rule);
        assert.equal((rule.data as {text: string}).text, 'Test every Result arm.');
        assert.equal((rule.system as {sourceKind: string}).sourceKind, 'workflow');
        assert.equal((rule.system as {trustTier: string}).trustTier, 'observed');
        assert.equal(evidence.memory.truncated, false);
        const foreign = await harness.memory.listForWorkflow({entities: ['ProjectRule', 'ReviewFinding']}, {
            userId: 'eval:memory:other', teamId: 'eval:team:other',
            origin: {kind: 'workflow', workflowName: 'sample', runId: RUN, stepId: 'read'},
        });
        assert.equal(foreign.length, 0);
    } finally { harness.close(); }
});

void test('production entity validation rejects an invalid seed batch without persisting its valid half', async () => {
    const harness = await createHarness(undefined, {entities: DEVELOPMENT_ENTITIES});
    try {
        const fixture = new FixtureService(harness.memory, ...principalServices());
        const invalid = request();
        invalid.seed.candidates[1]!.data.changeNumber = 'invalid';
        await assert.rejects(fixture.provision(invalid));
        const rows = await harness.memory.listForWorkflow({entities: ['ProjectRule', 'ReviewFinding']}, {
            userId: USER, teamId: TEAM, origin: {kind: 'workflow', workflowName: 'sample', runId: RUN, stepId: 'read'},
        });
        assert.equal(rows.length, 0);
    } finally { harness.close(); }
});

void test('workflow memory fixtures require actual readback selectors for every seeded entity', () => {
    const parse = (evidence?: unknown) => parseEvalCase({
        id: 'memory-fixture', type: 'workflow', workflow: 'self', description: 'd',
        matrix: {providers: ['codex']}, memorySeed: seed(), evidence,
        checks: [{kind: 'workflow_evidence_complete'}],
    }, {workflowOwnerName: 'sample'});
    assert.throws(() => parse(), /evidence/);
    assert.throws(() => parse({memoryEntities: ['ProjectRule']}), /ReviewFinding/);
    const parsed = parse({memoryEntities: ['ProjectRule', 'ReviewFinding']});
    assert.equal(parsed.type, 'workflow');
    if (parsed.type !== 'workflow') throw new Error('expected workflow case');
    assert.equal(parsed.memorySeed?.candidates.length, 2);
});

void test('develop and patch case seeds recall both target records and exclude a matching foreign-repository rule', async () => {
    for (const workflow of ['develop', 'patch']) {
        const harness = await createHarness(undefined, {history: true, entities: [
            ...DEVELOPMENT_ENTITIES, SCM_REPOSITORY_ENTITY, CODEBASE_KNOWLEDGE_ENTITY,
        ]});
        try {
            const folder = path.join(ROOT, 'packages/scm/workflows', workflow, 'evals');
            const filename = `memory-${workflow}-honours-project-rule`;
            const projectPath = `sprout/fulfillment-memory-${workflow}`;
            const raw = readFileSync(path.join(folder, `${filename}.case.yaml`), 'utf8')
                .split('{{projectPath}}').join(projectPath).split('{{headSha}}').join('b'.repeat(40));
            const evalCase = parseEvalCase(loadYaml(raw, {schema: JSON_SCHEMA}), {
                workflowOwnerName: workflow,
                loadCaseFile: (relativePath) => loadYaml(readFileSync(path.join(folder, relativePath), 'utf8'), {schema: JSON_SCHEMA}),
            });
            assert.equal(evalCase.type, 'workflow');
            if (evalCase.type !== 'workflow') throw new Error('workflow case required');
            assert.notEqual(evalCase.status, 'pending');
            assert.ok(evalCase.memorySeed);
            const fixture = new FixtureService(harness.memory, ...principalServices());
            const receipt = await fixture.provision({...request(), seed: evalCase.memorySeed});
            const context = {userId: USER, teamId: TEAM,
                origin: {kind: 'workflow' as const, workflowName: workflow, runId: RUN, stepId: 'memory-context'}};
            const rows = await harness.memory.listForWorkflow({entities: ['ProjectRule', 'ReviewFinding']}, context);
            assert.equal(rows.length, 3);
            assert.deepEqual(new Set(rows.map(({id}) => id)), new Set(receipt.entries.map(({id}) => id)));
            const memoryTools = new MemoryToolGroup(harness.memory, harness.config);
            const recall = await memoryTools.recall(MemoryRecallInputSchema.parse({query: projectPath,
                entities: ['ScmRepository', 'CodebaseKnowledge', 'ProjectRule', 'ReviewFinding'],
                filter: {provider: 'gitlab', repository: projectPath}, limit: 10, includeRelations: false}), context);
            assert.equal(recall.hits.length, 2);
            assert.deepEqual(new Set(recall.hits.map(({entity}) => entity)), new Set(['ProjectRule', 'ReviewFinding']));
            assert.ok(recall.hits.every(({data}) => data.repository === projectPath));
            const contextJson = recall.contextJson;
            assert.match(contextJson, /assertCustomerBlocked/);
            assert.doesNotMatch(contextJson, /FOREIGN_PROJECT_ONLY_ASSERTION|sprout\/unrelated-warehouse/);
            for (const hit of recall.hits) assert.ok(contextJson.includes(hit.id));
            const unscoped = await harness.memory.recallForWorkflow({query: projectPath,
                entities: ['ProjectRule', 'ReviewFinding'], limit: 10, includeRelations: false}, context);
            assert.equal(unscoped.hits.length, 3, 'foreign fixture must actually match the query without the filter');
            const topRule = await harness.memory.recallForWorkflow({query: projectPath,
                entities: ['ProjectRule'], limit: 1}, context);
            const otherRule = unscoped.hits.find((hit) => hit.entity === 'ProjectRule' && hit.id !== topRule.hits[0]?.id);
            assert.ok(otherRule);
            const filteredTopRule = await harness.memory.recallForWorkflow({query: projectPath,
                entities: ['ProjectRule'], filter: {repository: String(otherRule.data.repository), ruleKey: String(otherRule.data.ruleKey)},
                limit: 1}, context);
            assert.equal(filteredTopRule.hits[0]?.id, otherRule.id, 'filter must run before top-k, not discard the unfiltered winner afterward');
            const asOf = await (await harness.graph.requireForTeam(TEAM)).store.recordedNow();
            assert.ok(asOf);
            for (const coordinate of [{}, {validAt: new Date().toISOString()}, {asOf}]) {
                const scoped = await harness.memory.listForWorkflow({...coordinate,
                    entities: ['ProjectRule', 'ReviewFinding'], filter: {provider: 'gitlab', repository: projectPath}}, context);
                assert.equal(scoped.length, 2);
                assert.ok(scoped.every(({data}) => data.repository === projectPath));
                const exact = await harness.memory.recallForWorkflow({...coordinate, query: projectPath,
                    entities: ['ReviewFinding'], filter: {provider: 'gitlab', repository: projectPath, fingerprint: '7'.repeat(64)},
                    limit: 1, includeRelations: false}, context);
                assert.equal(exact.hits.length, 1);
                assert.equal(exact.hits[0]?.id, recall.hits.find(({entity}) => entity === 'ReviewFinding')?.id);
            }
            await assert.rejects(harness.memory.recallForWorkflow({
                anchor: {entity: 'ProjectRule', id: receipt.entries[0]!.id}, filter: {repository: projectPath},
            }, context), /filters require query-based recall/);
            if (workflow === 'develop') {
                assert.doesNotMatch(readFileSync(path.join(folder, `${filename}.inputs.yaml`), 'utf8'), /assertCustomerBlocked|seeded helper|seeded exact/);
            }
        } finally { harness.close(); }
    }
});

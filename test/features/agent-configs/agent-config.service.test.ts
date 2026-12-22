import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import {AgentConfigSchema, AGENT_CONFIG_SCHEMA_VERSION} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {InstalledSproutPackageRegistry} from '../../../src/features/integrations/packages';

function makeBuiltInDir(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-svc-'));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    for (const name of ['assistant', 'default']) {
        fs.writeFileSync(path.join(directory, `${name}.yaml`), [
            `schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}`,
            `name: ${name}`,
            'identity: { description: stub }',
            'llm: { profile: balanced }',
            'runtime: { mode: direct }',
            'tools: []',
        ].join('\n'));
        fs.writeFileSync(path.join(directory, `${name}.md`), 'placeholder');
    }
    return directory;
}

function makeService(t: TestContext): AgentConfigService {
    return new AgentConfigService(
        {builtInAgentsPath: makeBuiltInDir(t)} as AppConfig,
        {getSnapshot: () => []} as unknown as InstalledSproutPackageRegistry,
    );
}

void test('AgentConfigService loads built-in agents from YAML', (t) => {
    const service = makeService(t);
    service.onModuleInit();

    assert.deepEqual(service.listAll().map((agent) => agent.name), ['assistant', 'default']);
    assert.ok(service.byName('assistant'));
});

void test('AgentConfigService loads package-owned agents with canonical names', (t) => {
    const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'package-agent-svc-'));
    t.after(() => fs.rmSync(packageRoot, {recursive: true, force: true}));
    const directory = path.join(packageRoot, 'agents');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'jira-master.yaml'), [
        `schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}`,
        'name: "@sprout/jira/jira-master"',
        'identity: { description: stub }',
        'llm: { profile: balanced }',
        'runtime: { mode: direct }',
        'tools: []',
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'jira-master.md'), 'package prompt');
    const packages = {
        getSnapshot: () => [{
            packageRoot,
            metadata: {
                name: '@sprout/jira',
                agents: {directory: 'agents'},
            },
        }],
    } as unknown as InstalledSproutPackageRegistry;
    const service = new AgentConfigService(
        {builtInAgentsPath: makeBuiltInDir(t)} as AppConfig,
        packages,
    );

    service.onModuleInit();

    assert.deepEqual(service.listAll().map((agent) => agent.name), [
        'assistant',
        'default',
        '@sprout/jira/jira-master',
    ]);
    assert.ok(service.byName('@sprout/jira/jira-master'));
    assert.equal(service.byName('jira-master'), undefined);
});

void test('AgentConfigService rejects duplicate canonical package agent names', (t) => {
    const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'duplicate-package-agent-svc-'));
    t.after(() => fs.rmSync(packageRoot, {recursive: true, force: true}));
    const directory = path.join(packageRoot, 'agents');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'jira-master.yaml'), [
        `schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}`,
        'name: "@sprout/jira/jira-master"',
        'identity: { description: stub }',
        'llm: { profile: balanced }',
        'runtime: { mode: direct }',
        'tools: []',
    ].join('\n'));
    fs.writeFileSync(path.join(directory, 'jira-master.md'), 'package prompt');
    const installed = {
        packageRoot,
        metadata: {
            name: '@sprout/jira',
            agents: {directory: 'agents'},
        },
    };
    const service = new AgentConfigService(
        {builtInAgentsPath: makeBuiltInDir(t)} as AppConfig,
        {getSnapshot: () => [installed, installed]} as unknown as InstalledSproutPackageRegistry,
    );

    assert.throws(() => service.onModuleInit(), /Duplicate global agent/u);
});

void test('SCM package developer is workflow-only and unavailable for delegation', () => {
    const source = fs.readFileSync(path.resolve('packages/scm/agents/developer.yaml'), 'utf8');
    const parsed = loadYaml(source) as Record<string, unknown>;
    const identity = parsed.identity as Record<string, unknown>;
    const developer = AgentConfigSchema.parse({
        ...parsed,
        identity: {
            ...identity,
            task: fs.readFileSync(path.resolve('packages/scm/agents/developer.md'), 'utf8'),
        },
    });

    assert.equal(developer.delegation?.delegable, false);
});

void test('AgentConfigService fires a reload event after rebuilding the built-in catalog', (t) => {
    const service = makeService(t);
    service.onModuleInit();
    let reloads = 0;
    const unsubscribe = service.onReload(() => reloads++);

    service.reload();
    unsubscribe();
    service.reload();

    assert.equal(reloads, 1);
});

void test('AgentConfigService rejects a built-in agent with an unknown LLM profile', (t) => {
    const directory = makeBuiltInDir(t);
    fs.writeFileSync(path.join(directory, 'assistant.yaml'), [
        `schemaVersion: ${AGENT_CONFIG_SCHEMA_VERSION}`,
        'name: assistant',
        'identity: { description: stub }',
        'llm: { profile: unavailable }',
        'runtime: { mode: direct }',
        'tools: []',
    ].join('\n'));
    const service = new AgentConfigService(
        {builtInAgentsPath: directory} as AppConfig,
        {getSnapshot: () => []} as unknown as InstalledSproutPackageRegistry,
    );

    assert.throws(() => service.onModuleInit(), /llm\.profile: unknown LLM profile/u);
});

import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {ChangeAuthorDraftSchema} from '@sprout/scm/contracts';
import {z} from '@sprout/sdk/package';
import {
    buildDockerEnv,
    buildDockerInvocation,
    buildRunStageEnv,
    createDockerHomeMount,
    isMutatingDockerRun,
    resolveDockerContext,
    serializeDockerEnvFile,
    splitDockerEnv,
} from '../../../../../../src/features/agents/llm/executors/runtime/docker';
import {
    CONTAINER_WORKER_GID,
    CONTAINER_WORKER_UID,
} from '../../../../../../src/features/agents/llm/executors/runtime/constants';
import {OPEN_EGRESS_GRANT} from '../../../../../../src/features/agents/llm/executors/runtime/egress/egress-backend';
import {applyAuthEnv} from '../../../../../../src/features/agents/llm/executors/runtime/helpers';
import {LlmCredentialError} from '../../../../../../src/features/agents/llm/executors/api/credentials';
import type {
    DockerContext,
    DockerStorageMount,
} from '../../../../../../src/features/agents/llm/executors/runtime/types';
import {createTestDockerRuntime} from '../../../../../helpers/docker-runtime.helper';

const API_KEYS = {codex: 'sk-proj-openai-sentinel', claude: 'sk-ant-api03-anthropic-sentinel'} as const;

function dockerContext(overrides: Partial<DockerContext> = {}): DockerContext {
    return {
        provider: 'codex',
        runId: 'run-1',
        issueKey: null,
        dockerImage: 'registry.example.com/sprout-worker:test',
        agentName: 'developer',
        cwd: '/workspace/repo',
        mcplsEnabled: true,
        mounts: [],
        accessToken: API_KEYS[overrides.provider ?? 'codex'],
        prompt: 'implement',
        systemPrompt: 'develop safely',
        model: 'gpt-test',
        reasoningEffort: 'high',
        sessionId: null,
        responseSchemaType: 'worker',
        responseSchema: null,
        responseContract: null,
        restrictNativeTools: false,
        mcpToolNames: null,
        externalMcpServers: [],
        slackChannelId: null,
        slackThreadTs: null,
        slackUserId: null,
        slackTeamId: null,
        parentRunId: null,
        mcpSocketHandler: null,
        ...overrides,
    };
}

void test('Docker env-file keeps secrets out of plain command arguments and encodes multiline values', () => {
    const env = {
        OPENAI_API_KEY: 'api-key-secret',
        LLM_SESSION_ID: 'native-session-secret',
        LLM_PROMPT: 'line one\nline two',
        LLM_PROVIDER: 'codex',
    };
    const split = splitDockerEnv(env);

    assert.deepEqual(split.plainEnv, {LLM_PROVIDER: 'codex'});
    assert.deepEqual(split.secretEnv, {
        OPENAI_API_KEY: 'api-key-secret',
        LLM_SESSION_ID: 'native-session-secret',
        LLM_PROMPT: 'line one\nline two',
    });
    const serialized = serializeDockerEnvFile(split.secretEnv);
    assert.match(serialized, /LLM_PROMPT__BASE64=/);
    assert.match(serialized, /SPROUT_BASE64_ENV_KEYS=LLM_PROMPT/);
    assert.doesNotMatch(serialized, /line one|line two/);
});

for (const [provider, key, foreignKey] of [
    ['codex', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    ['claude', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
] as const) {
    void test(`Docker invocation file-backs the ${provider} API key before Docker receives the environment`, async (t: TestContext) => {
        const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-runtime-sessions-'));
        const runtime = createTestDockerRuntime({sessionsDir});
        const context = dockerContext({provider});
        const homeMount = createDockerHomeMount(runtime, context, {
            providerName: provider,
            subdir: 'sessions',
            containerPath: `/home/node/.${provider}`,
        });
        t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));

        const invocation = await buildDockerInvocation(
            runtime,
            provider,
            'stream-json',
            context,
            homeMount,
            OPEN_EGRESS_GRANT,
        );
        const envFileIndex = invocation.args.indexOf('--env-file');
        assert.notEqual(envFileIndex, -1);
        const envFileContents = readFileSync(invocation.args[envFileIndex + 1], 'utf8');
        const valueMountSuffix = ':/tmp/sprout-secret-env:rw';
        const valueMount = invocation.args.find((arg) => arg.endsWith(valueMountSuffix));
        assert.ok(valueMount);
        const valuesDir = valueMount.slice(0, -valueMountSuffix.length);

        assert.match(envFileContents, new RegExp(`${key}__FILE=/tmp/sprout-secret-env/${key}.value`, 'u'));
        assert.match(envFileContents, new RegExp(`SPROUT_FILE_ENV_KEYS=[^\\n]*${key}`, 'u'));
        assert.equal(readFileSync(path.join(valuesDir, `${key}.value`), 'utf8'), API_KEYS[provider]);
        assert.equal(envFileContents.includes(`${key}=`), false);
        assert.equal(envFileContents.includes(foreignKey), false);
        assert.equal(envFileContents.includes(API_KEYS[provider]), false);
        assert.equal(invocation.args.join('\n').includes(API_KEYS[provider]), false);

        await invocation.cleanup?.();
    });

    void test(`applyAuthEnv passes only the ${provider} API key and nothing else`, () => {
        const env: Record<string, string> = {};
        applyAuthEnv(env, dockerContext({provider}));
        assert.deepEqual(env, {[key]: API_KEYS[provider]});

        const withoutKey: Record<string, string> = {};
        applyAuthEnv(withoutKey, dockerContext({provider, accessToken: null}));
        assert.deepEqual(withoutKey, {});
    });

    void test(`applyAuthEnv refuses a value that is not a ${provider} API key without exposing it`, () => {
        for (const accessToken of [
            API_KEYS[provider === 'codex' ? 'claude' : 'codex'],
            'sk-ant-oat01-login-token',
            'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln',
            'opaque-token',
        ]) {
            const env: Record<string, string> = {};
            assert.throws(
                () => applyAuthEnv(env, dockerContext({provider, accessToken})),
                (error: unknown) => error instanceof LlmCredentialError
                    && /API key/u.test(error.message)
                    && !error.message.includes(accessToken),
            );
            assert.deepEqual(env, {});
        }
    });
}

void test('run environment exposes external MCP OAuth tokens only through token env vars', () => {
    const env = buildDockerEnv(createTestDockerRuntime(), 'codex', dockerContext({
        externalMcpServers: [{
            name: 'jira_remote',
            url: 'https://mcp.example.com/mcp',
            transport: 'http',
            bearerToken: 'mcp-oauth-secret',
        }],
    }));

    assert.equal(env.MCP_OAUTH_TOKEN_JIRA_REMOTE, 'mcp-oauth-secret');
    assert.deepEqual(JSON.parse(env.EXTERNAL_MCP_SERVERS_JSON ?? ''), [{
        name: 'jira_remote',
        url: 'https://mcp.example.com/mcp',
        transport: 'http',
        bearerTokenEnvVar: 'MCP_OAUTH_TOKEN_JIRA_REMOTE',
    }]);
    assert.equal(env.EXTERNAL_MCP_SERVERS_JSON?.includes('mcp-oauth-secret'), false);
});

void test('large Docker secrets use a private worker-writable value mount outside the env file', async (t: TestContext) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-runtime-sessions-'));
    const runtime = createTestDockerRuntime({sessionsDir});
    const largePrompt = 'large-secret-value-'.repeat(2_048);
    const context = dockerContext({prompt: largePrompt});
    const homeMount = createDockerHomeMount(runtime, context, {
        providerName: 'codex',
        subdir: 'sessions',
        containerPath: '/home/node/.codex',
    });
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));

    const invocation = await buildDockerInvocation(
        runtime,
        'codex',
        'jsonl',
        context,
        homeMount,
        OPEN_EGRESS_GRANT,
    );
    const envFileIndex = invocation.args.indexOf('--env-file');
    assert.notEqual(envFileIndex, -1);
    const envFilePath = invocation.args[envFileIndex + 1];
    assert.equal(typeof envFilePath, 'string');
    const envFileDir = path.dirname(envFilePath);
    const valueMountSuffix = ':/tmp/sprout-secret-env:rw';
    const valueMount = invocation.args.find((arg) => arg.endsWith(valueMountSuffix));
    assert.ok(valueMount);
    const valuesDir = valueMount.slice(0, -valueMountSuffix.length);
    const promptFile = path.join(valuesDir, 'LLM_PROMPT.value');

    assert.equal(valuesDir, path.join(envFileDir, 'values'));
    assert.notEqual(valuesDir, envFileDir);
    assert.equal(invocation.args.includes(`${envFileDir}:/tmp/sprout-secret-env:rw`), false);
    assert.equal(invocation.args.some((arg) => arg.includes('/tmp/sprout-secret-env:ro')), false);
    assert.equal(lstatSync(envFileDir).isSymbolicLink(), false);
    assert.equal(lstatSync(valuesDir).isSymbolicLink(), false);
    assert.equal(lstatSync(promptFile).isSymbolicLink(), false);
    assert.equal(lstatSync(envFileDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(envFilePath).mode & 0o777, 0o600);
    assert.equal(lstatSync(valuesDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(promptFile).mode & 0o777, 0o600);
    assert.equal(lstatSync(valuesDir).uid, CONTAINER_WORKER_UID);
    assert.equal(lstatSync(valuesDir).gid, CONTAINER_WORKER_GID);
    assert.equal(lstatSync(promptFile).uid, CONTAINER_WORKER_UID);
    assert.equal(lstatSync(promptFile).gid, CONTAINER_WORKER_GID);
    assert.equal(readFileSync(promptFile, 'utf8'), largePrompt);

    const envFileContents = readFileSync(envFilePath, 'utf8');
    assert.match(envFileContents, /LLM_PROMPT__FILE=\/tmp\/sprout-secret-env\/LLM_PROMPT\.value/u);
    assert.match(envFileContents, /SPROUT_FILE_ENV_KEYS=[^\n]*LLM_PROMPT/u);
    assert.equal(envFileContents.includes(largePrompt), false);
    assert.equal(invocation.args.join('\n').includes(largePrompt), false);

    await invocation.cleanup?.();
    assert.equal(existsSync(homeMount.cleanupRoot), false);
});

void test('run environment is driven by runtime cwd and MCPLS without repository lifecycle metadata', () => {
    const env = buildRunStageEnv(createTestDockerRuntime(), 'codex', dockerContext(), OPEN_EGRESS_GRANT);

    assert.equal(env.AGENT_RUNTIME_CWD, '/workspace/repo');
    assert.equal(env.WORKDIR, '/workspace/repo');
    assert.equal(env.MCPLS_ENABLED, 'true');
    assert.equal(env.LLM_PROMPT, 'implement');
    for (const removedKey of [
        'WORK_REPOSITORY',
        'WORK_BRANCH',
        'BASE_BRANCH',
        'INSTALL_DEPENDENCIES',
        'WORKSPACE_INSPECTION_ENABLED',
    ]) {
        assert.equal(env[removedKey], undefined);
    }
});

void test('run environment explicitly restricts native tools independently of schema and mounts', () => {
    const env = buildRunStageEnv(
        createTestDockerRuntime(),
        'claude',
        dockerContext({
            mounts: [{
                storageId: 'storage-repository',
                backendRef: 'sprout-storage-repository',
                target: '/workspace',
                access: 'readOnly',
            }],
            responseSchemaType: 'worker',
            restrictNativeTools: true,
        }),
        OPEN_EGRESS_GRANT,
    );

    assert.equal(env.LLM_RESTRICT_NATIVE_TOOLS, '1');
});

void test('run environment derives the response contract from a custom response schema', () => {
    const responseSchema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };
    for (const provider of ['codex', 'claude'] as const) {
        const env = buildRunStageEnv(
            createTestDockerRuntime(), provider, dockerContext({provider, responseSchema}), OPEN_EGRESS_GRANT,
        );
        assert.equal(env.LLM_RESPONSE_SCHEMA, JSON.stringify(responseSchema));
        assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /The object must match this JSON Schema:/u);
        assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /"properties":\{"summary":\{"type":"string"\}\}/u);
        assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /If a dedicated final-output tool such as StructuredOutput is available/u);
        assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /Otherwise, return exactly one JSON object/u);
    }
});

void test('run environment omits unsupported native Codex response schemas but keeps the textual contract', () => {
    const responseSchema = z.toJSONSchema(ChangeAuthorDraftSchema, {
        target: 'draft-2020-12',
        io: 'input',
    }) as Record<string, unknown>;
    const env = buildRunStageEnv(
        createTestDockerRuntime(),
        'codex',
        dockerContext({responseSchema}),
        OPEN_EGRESS_GRANT,
    );

    assert.equal(env.LLM_RESPONSE_SCHEMA, undefined);
    assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /The object must match this JSON Schema:/u);
    assert.match(env.LLM_RESPONSE_CONTRACT ?? '', /"completion"/u);
});

void test('run environment strips the dialect declaration from a contract bundle response schema', () => {
    const responseSchema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $ref: '#/$defs/root',
        $defs: {
            root: {
                type: 'object',
                properties: {summary: {type: 'string'}},
                required: ['summary'],
                additionalProperties: false,
            },
        },
    };
    const env = buildRunStageEnv(
        createTestDockerRuntime(),
        'claude',
        dockerContext({responseSchema}),
        OPEN_EGRESS_GRANT,
    );

    const serialized = JSON.parse(env.LLM_RESPONSE_SCHEMA ?? '') as Record<string, unknown>;
    assert.equal('$schema' in serialized, false);
    assert.equal('$ref' in serialized, false);
    assert.equal(serialized.type, 'object');
    assert.deepEqual(serialized.required, ['summary']);
    assert.deepEqual(serialized.$defs, responseSchema.$defs);
});

void test('run environment keeps a response schema that does not wrap a contract bundle', () => {
    const responseSchema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };
    const env = buildRunStageEnv(
        createTestDockerRuntime(),
        'claude',
        dockerContext({responseSchema}),
        OPEN_EGRESS_GRANT,
    );

    assert.deepEqual(
        JSON.parse(env.LLM_RESPONSE_SCHEMA ?? '') as Record<string, unknown>,
        responseSchema,
    );
});

void test('run environment gives Claude the object-rooted change author schema', () => {
    const responseSchema = z.toJSONSchema(ChangeAuthorDraftSchema, {
        target: 'draft-2020-12',
        io: 'input',
    }) as Record<string, unknown>;
    const rootCombinators = ['oneOf', 'anyOf', 'allOf'] as const;

    assert.equal(responseSchema.type, 'object');
    for (const keyword of rootCombinators) {
        assert.equal(keyword in responseSchema, false);
    }

    const env = buildRunStageEnv(
        createTestDockerRuntime(),
        'claude',
        dockerContext({responseSchema}),
        OPEN_EGRESS_GRANT,
    );
    const serialized = JSON.parse(env.LLM_RESPONSE_SCHEMA ?? '') as Record<string, unknown>;
    const completion = (serialized.properties as Record<string, Record<string, unknown>>)
        .completion;
    const completionBranches = completion.oneOf as Array<{
        properties?: {status?: {const?: unknown}};
    }>;

    assert.equal('$schema' in serialized, false);
    assert.equal(serialized.type, 'object');
    for (const keyword of rootCombinators) {
        assert.equal(keyword in serialized, false);
    }
    assert.deepEqual(
        completionBranches.map((branch) => branch.properties?.status?.const),
        ['completed', 'incomplete'],
    );
});

void test('Docker invocation mounts workflow-selected storages and allows multiple writable mounts', async (t: TestContext) => {
    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-runtime-sessions-'));
    const runtime = createTestDockerRuntime({sessionsDir});
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const mounts: DockerStorageMount[] = [
        {
            storageId: 'storage-repository',
            backendRef: 'sprout-storage-repository',
            target: '/workspace',
            access: 'readWrite',
        },
        {
            storageId: 'storage-cache',
            backendRef: 'sprout-storage-cache',
            target: '/cache',
            access: 'readWrite',
        },
        {
            storageId: 'storage-input',
            backendRef: 'sprout-storage-input',
            target: '/inputs',
            access: 'readOnly',
        },
    ];
    const invocation = await buildDockerInvocation(
        runtime,
        'codex',
        'jsonl',
        dockerContext({mounts}),
        createDockerHomeMount(runtime, dockerContext({mounts}), {
            providerName: 'codex',
            subdir: 'sessions',
            containerPath: '/home/node/.codex',
        }),
        OPEN_EGRESS_GRANT,
    );
    const serializedArgs = invocation.args.join(' ');

    assert.match(serializedArgs, /type=volume,source=sprout-storage-repository,target=\/workspace(?:\s|$)/);
    assert.match(serializedArgs, /type=volume,source=sprout-storage-cache,target=\/cache(?:\s|$)/);
    assert.match(serializedArgs, /type=volume,source=sprout-storage-input,target=\/inputs,readonly/);
    assert.equal(invocation.args.includes('--workdir'), false);
    assert.equal(serializedArgs.includes(API_KEYS.codex), false);
    await invocation.cleanup?.();
});

void test('Docker runtime rejects unsafe backend references and classifies only writable mounts as mutating', async (t: TestContext) => {
    const writableContext = {
        agent: 'developer',
        mode: 'agent' as const,
        runtimeMounts: [{name: 'repo', target: '/workspace', access: 'readWrite' as const}],
    };
    const readOnlyContext = {
        agent: 'reviewer',
        mode: 'agent' as const,
        runtimeMounts: [{name: 'repo', target: '/workspace', access: 'readOnly' as const}],
    };
    assert.equal(isMutatingDockerRun(writableContext), true);
    assert.equal(isMutatingDockerRun(readOnlyContext), false);

    const sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'sprout-runtime-sessions-'));
    const runtime = createTestDockerRuntime({sessionsDir});
    t.after(() => rmSync(sessionsDir, {recursive: true, force: true}));
    const unsafeContext = dockerContext({
        mounts: [{
            storageId: 'unsafe',
            backendRef: 'unsafe,readonly',
            target: '/workspace',
            access: 'readWrite',
        }],
    });
    await assert.rejects(
        buildDockerInvocation(
            runtime,
            'codex',
            'jsonl',
            unsafeContext,
            createDockerHomeMount(runtime, unsafeContext, {
                providerName: 'codex',
                subdir: 'sessions',
                containerPath: '/home/node/.codex',
            }),
            OPEN_EGRESS_GRANT,
        ),
        /backend reference is invalid/,
    );
});

void test('resolveDockerContext maps runtime-owned cwd, MCPLS and native-tool restriction', () => {
    const mounts: DockerStorageMount[] = [{
        storageId: 'repo',
        backendRef: 'sprout-storage-repo',
        target: '/workspace',
        access: 'readWrite',
    }];
    const resolved = resolveDockerContext(
        createTestDockerRuntime(),
        'codex',
        {
            agent: 'developer',
            scopeId: 'workflow:run-1',
            mode: 'agent',
            runtimeCwd: '/workspace/repo',
            runtimeMcplsEnabled: true,
            restrictNativeTools: true,
        },
        'implement',
        null,
        mounts,
    );

    assert.equal(resolved.cwd, '/workspace/repo');
    assert.equal(resolved.mcplsEnabled, true);
    assert.equal(resolved.restrictNativeTools, true);
    assert.deepEqual(resolved.mounts, mounts);
});

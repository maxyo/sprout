import assert from 'node:assert/strict';
import {
    copyFileSync,
    mkdtempSync,
    mkdirSync,
    rmSync,
    symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const REPOSITORY_SOURCE = path.join(OVERLAY_EVAL_ROOT, 'eval-trace.repository.ts');
const CONTRACTS_SOURCE = path.join(OVERLAY_EVAL_ROOT, 'eval-request-contracts.ts');
const RUNTIME_DIAGNOSTICS_SOURCE = path.join(OVERLAY_EVAL_ROOT, 'eval-runtime-diagnostics.service.ts');

type EvalTraceRepositoryModule = {
    MAX_EVAL_DECODED_TEXT_BYTES: number;
    collectDecodedText(items: unknown[]): string;
    EvalTraceRepository: new (...dependencies: unknown[]) => {
        getWorkflowAgentRuns(
            workflowRunId: string,
            requestedRuntimeMode: 'configured' | 'agent',
        ): Promise<{
            agentRuns: Array<{
                runId: number;
                inputTokens: number | null;
                failure?: {code: string; message: string} | null;
            }>;
            truncated: boolean;
        }>;
    };
};

let evalTraceRepository: EvalTraceRepositoryModule;
let overlayModuleRoot: string | null = null;
let repositoryModulePath: string | null = null;

before(() => {
    overlayModuleRoot = mkdtempSync(path.join(os.tmpdir(), 'eval-trace-module-'));
    const evalDirectory = path.join(overlayModuleRoot, 'src/eval');
    mkdirSync(evalDirectory, {recursive: true});
    repositoryModulePath = path.join(evalDirectory, path.basename(REPOSITORY_SOURCE));
    copyFileSync(REPOSITORY_SOURCE, repositoryModulePath);
    copyFileSync(CONTRACTS_SOURCE, path.join(evalDirectory, path.basename(CONTRACTS_SOURCE)));
    copyFileSync(RUNTIME_DIAGNOSTICS_SOURCE, path.join(evalDirectory, path.basename(RUNTIME_DIAGNOSTICS_SOURCE)));
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'src/features'),
        path.join(overlayModuleRoot, 'src/features'),
        'dir',
    );
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'src/platform'),
        path.join(overlayModuleRoot, 'src/platform'),
        'dir',
    );
    symlinkSync(
        path.join(REPOSITORY_ROOT, 'node_modules'),
        path.join(overlayModuleRoot, 'node_modules'),
        'dir',
    );
    evalTraceRepository = require(repositoryModulePath) as EvalTraceRepositoryModule;
});

after(() => {
    if (repositoryModulePath !== null) delete require.cache[repositoryModulePath];
    if (overlayModuleRoot !== null) {
        rmSync(overlayModuleRoot, {recursive: true, force: true});
    }
});

void test('collectDecodedText reads persisted message text without exposing tool payloads', () => {
    const decoded = evalTraceRepository.collectDecodedText([
        {
            path: 'session/context.txt',
            contentBase64: Buffer.from('executor file text', 'utf8').toString('base64'),
        },
        {role: 'user', content: 'OpenAI compact text'},
        {
            role: 'assistant',
            content: [
                {type: 'text', text: 'Anthropic assistant text'},
                {type: 'tool_use', input: {token: 'tool-use-secret'}},
            ],
        },
        {
            role: 'user',
            content: [
                {type: 'tool_result', content: 'tool-result-secret'},
                {type: 'text', text: 'Anthropic user text'},
            ],
        },
        {role: 'function', content: 'function-secret'},
        {content: 'unscoped-secret'},
    ]);

    assert.match(decoded, /executor file text/u);
    assert.match(decoded, /OpenAI compact text/u);
    assert.match(decoded, /Anthropic assistant text/u);
    assert.match(decoded, /Anthropic user text/u);
    assert.doesNotMatch(decoded, /tool-use-secret/u);
    assert.doesNotMatch(decoded, /tool-result-secret/u);
    assert.doesNotMatch(decoded, /function-secret/u);
    assert.doesNotMatch(decoded, /unscoped-secret/u);
});

void test('collectDecodedText enforces its byte cap without splitting UTF-8', () => {
    const {MAX_EVAL_DECODED_TEXT_BYTES} = evalTraceRepository;
    const label = '\n--- user ---\n';
    const asciiBytes = MAX_EVAL_DECODED_TEXT_BYTES - Buffer.byteLength(label, 'utf8') - 1;
    const decoded = evalTraceRepository.collectDecodedText([{
        role: 'user',
        content: `${'a'.repeat(asciiBytes)}€`,
    }]);

    assert.equal(decoded, `${label}${'a'.repeat(asciiBytes)}`);
    assert.ok(Buffer.byteLength(decoded, 'utf8') <= MAX_EVAL_DECODED_TEXT_BYTES);
    assert.doesNotMatch(decoded, /�/u);
});

void test('workflow agent telemetry keeps bounded failed-run diagnostics', async () => {
    const runs = {
        find: async () => [
            {
                id: 17,
                agent: 'review-scout',
                workflowNodeId: 'warmup',
                mode: 'agent',
                status: 'failed',
                errorCode: 'provider_failed',
                errorMessage: 'Authorization: Bearer sk-ant-super-secret-token',
                inputTokens: null,
                cachedInputTokens: null,
                outputTokens: null,
                cachedInputStatus: null,
                cachedInputSource: null,
                promptMetadataJson: null,
            },
            {
                id: 18,
                agent: 'healthy-agent',
                workflowNodeId: 'done',
                mode: 'agent',
                status: 'completed',
                errorCode: 'should_not_be_reported',
                errorMessage: 'successful run should not expose this',
                inputTokens: 12,
                cachedInputTokens: 0,
                outputTokens: 3,
                cachedInputStatus: 'zero',
                cachedInputSource: null,
                promptMetadataJson: null,
            },
            {
                id: 19,
                agent: 'failed-without-metadata',
                workflowNodeId: 'retry',
                mode: 'agent',
                status: 'failed',
                errorCode: null,
                errorMessage: null,
                inputTokens: null,
                cachedInputTokens: null,
                outputTokens: null,
                cachedInputStatus: null,
                cachedInputSource: null,
                promptMetadataJson: null,
            },
        ],
    };
    const repository = new evalTraceRepository.EvalTraceRepository(
        runs,
        {find: async () => []},
        {findOne: async () => null},
    );

    const result = await repository.getWorkflowAgentRuns('workflow-1', 'agent');

    assert.equal(result.agentRuns.length, 3);
    assert.deepEqual(result.agentRuns[0]?.failure, {
        code: 'provider_failed',
        message: 'Authorization: Bearer [REDACTED]',
    });
    assert.equal(result.agentRuns[0]?.inputTokens, null);
    assert.equal(result.agentRuns[1]?.failure, null);
    assert.deepEqual(result.agentRuns[2]?.failure, {
        code: 'agent_run_failed',
        message: 'Agent run failed.',
    });
    assert.doesNotMatch(JSON.stringify(result), /sk-ant-super-secret-token/u);
});

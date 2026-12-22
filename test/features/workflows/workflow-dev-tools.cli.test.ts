import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {runWorkflowEvalCli} from '../../../src/features/workflows/workflow-eval.cli';
import {runWorkflowExplainCli} from '../../../src/features/workflows/workflow-explain.cli';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

type CapturedCliRun = {
    exitCode: number;
    stdout: string;
    stderr: string;
};

const INPUT_CONTRACT = 'sprout://contracts/dev-tools-input';
const PLAN_CONTRACT = 'sprout://contracts/dev-tools-plan';
const GATE_CONTRACT = 'sprout://contracts/dev-tools-gate';
const OUTPUT_CONTRACT = 'sprout://contracts/dev-tools-output';

void test('workflow eval CLI validates explicit completion timestamps and leaves omitted timestamps unknown', {
    concurrency: false,
}, async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-step-time-'));
    try {
        const catalogRoot = path.join(baseDir, 'catalog');
        writeDevToolsPackage(path.join(catalogRoot, 'dev-tools'));
        const inputsFile = path.join(baseDir, 'inputs.json');
        const stepsFile = path.join(baseDir, 'steps.json');
        writeFileSync(inputsFile, JSON.stringify({items: ['a'], label: 'release'}));
        const args = ['--root', catalogRoot, '--workflow', 'dev-tools-example', '--inputs', inputsFile,
            '--steps', stepsFile, '--expr', '${steps.plan.runtime.finishedAt}'];
        const output = {total: 1, label: 'release'};
        const finishedAt = '2026-09-16T03:59:47.516Z';
        writeFileSync(stepsFile, JSON.stringify({plan: {$output: output, $runtime: {finishedAt}}}));
        const explicit = await captureEval(args);
        assert.equal(explicit.exitCode, 0, explicit.stderr);
        assert.equal((JSON.parse(explicit.stdout) as {value: unknown}).value, finishedAt);
        writeFileSync(stepsFile, JSON.stringify({plan: output}));
        const missing = await captureEval(args);
        assert.equal(missing.exitCode, 0, missing.stderr);
        assert.equal((JSON.parse(missing.stdout) as {value: unknown}).value, null);
        for (const runtime of [{finishedAt: 'before the draft'}, {finishedAt, authorTimestamp: finishedAt}]) {
            writeFileSync(stepsFile, JSON.stringify({plan: {$output: output, $runtime: runtime}}));
            const invalid = await captureEval(args);
            assert.notEqual(invalid.exitCode, 0);
            assert.match(invalid.stderr, /\$runtime/);
        }
    } finally {
        rmSync(baseDir, {recursive: true, force: true});
    }
});

void test('workflow eval CLI evaluates expressions and steps over a fixture', {
    concurrency: false,
}, async () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-dev-tools-'));
    try {
        const catalogRoot = path.join(baseDir, 'catalog');
        writeDevToolsPackage(path.join(catalogRoot, 'dev-tools'));
        const inputsFile = path.join(baseDir, 'inputs.json');
        writeFileSync(
            inputsFile,
            JSON.stringify({items: ['a', 'b'], label: 'release'}),
            'utf8',
        );
        const stepsFile = path.join(baseDir, 'steps.yaml');
        writeFileSync(
            stepsFile,
            'plan:\n  total: 2\n  label: release\n',
            'utf8',
        );
        const base = ['--root', catalogRoot, '--workflow', 'dev-tools-example'];

        const expression = await captureEval([
            ...base,
            '--inputs',
            inputsFile,
            '--steps',
            stepsFile,
            '--expr',
            "${(((steps.plan.output.total * 2) > 3) ? steps.plan.output.label : \"none\")}",
        ]);
        assert.equal(expression.exitCode, 0, expression.stderr);
        const evaluated = JSON.parse(expression.stdout) as {
            mode: string;
            type: string;
            value: unknown;
            environmentDigest: string;
        };
        assert.equal(evaluated.mode, 'expr');
        assert.equal(evaluated.type, 'string');
        assert.equal(evaluated.value, 'release');
        assert.match(evaluated.environmentDigest, /^sha256:[a-f0-9]{64}$/u);

        const inputsOnly = await captureEval([
            ...base,
            '--inputs',
            inputsFile,
            '--expr',
            'inputs.items.length',
        ]);
        assert.equal(inputsOnly.exitCode, 0, inputsOnly.stderr);
        assert.equal(
            (JSON.parse(inputsOnly.stdout) as {value: unknown}).value,
            2,
        );

        const step = await captureEval([
            ...base,
            '--inputs',
            inputsFile,
            '--steps',
            stepsFile,
            '--step',
            'gate',
        ]);
        assert.equal(step.exitCode, 0, step.stderr);
        const stepResult = JSON.parse(step.stdout) as {
            mode: string;
            step: string;
            admitted: boolean;
            slots: {slot: string; status: string; value: unknown}[];
        };
        assert.equal(stepResult.mode, 'step');
        assert.equal(stepResult.step, 'gate');
        assert.equal(stepResult.admitted, true);
        assert.deepEqual(
            stepResult.slots.map((slot) => slot.slot),
            ['when', 'assert[0].items[0]', 'value'],
        );
        assert.equal(stepResult.slots[0]?.value, true);
        assert.deepEqual(stepResult.slots[2]?.value, {ok: true});

        const typeError = await captureEval([
            ...base,
            '--inputs',
            inputsFile,
            '--steps',
            stepsFile,
            '--expr',
            '${steps.plan.output.missingField}',
        ]);
        assert.equal(typeError.exitCode, 1);
        assert.equal(typeError.stdout, '');
        assert.match(typeError.stderr, /failed type checking/u);
        assert.match(typeError.stderr, /missingField/u);

        const invalidInputs = path.join(baseDir, 'inputs.invalid.json');
        writeFileSync(invalidInputs, JSON.stringify({items: ['a']}), 'utf8');
        const inputError = await captureEval([
            ...base,
            '--inputs',
            invalidInputs,
            '--expr',
            'inputs.label',
        ]);
        assert.equal(inputError.exitCode, 1);
        assert.match(inputError.stderr, /Workflow inputs does not match contract/u);

        const missingMode = await captureEval([...base, '--inputs', inputsFile]);
        assert.equal(missingMode.exitCode, 1);
        assert.match(missingMode.stderr, /exactly one of --step or --expr/u);
    } finally {
        rmSync(baseDir, {recursive: true, force: true});
    }
});

void test('workflow explain CLI reports the typed environment per step', {
    concurrency: false,
}, () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-dev-tools-explain-'));
    try {
        const catalogRoot = path.join(baseDir, 'catalog');
        writeDevToolsPackage(path.join(catalogRoot, 'dev-tools'));
        const base = ['--root', catalogRoot, '--workflow', 'dev-tools-example'];

        const text = captureExplain(base);
        assert.equal(text.exitCode, 0, text.stderr);
        assert.match(text.stdout, /^workflow {3}dev-tools-example \(entrypoint\)/u);
        assert.match(text.stdout, /inputs {5}sprout:\/\/contracts\/dev-tools-input/u);
        assert.match(text.stdout, /js env {5}sha256:[a-f0-9]{64}/u);
        assert.match(text.stdout, /^ {2}inputs {7}sprout:\/\/contracts\/dev-tools-input$/mu);
        assert.match(text.stdout, /steps \(topological order, 3\)/u);
        assert.match(
            text.stdout,
            / {2}1 {2}plan {2}· {2}value\n {7}depends {3}—\n/u,
        );
        assert.match(
            text.stdout,
            /admission conditional — when; output is nullable/u,
        );
        assert.match(
            text.stdout,
            /output {4}\(dev-tools-gate\) \| null \(produces sprout:\/\/contracts\/dev-tools-gate\)/u,
        );
        assert.match(
            text.stdout,
            /reads {5}steps\.plan\.output → sprout:\/\/contracts\/dev-tools-plan/u,
        );

        const json = captureExplain([...base, '--json']);
        assert.equal(json.exitCode, 0, json.stderr);
        const view = JSON.parse(json.stdout) as {
            name: string;
            steps: {
                id: string;
                kind: string;
                conditional: boolean;
                producesContractId: string | null;
                output: {contractId: string | null; fields: {name: string}[]};
                expressions: {slot: string}[];
            }[];
            roots: {name: string}[];
        };
        assert.equal(view.name, 'dev-tools-example');
        assert.deepEqual(view.steps.map((step) => step.id), ['plan', 'gate', 'outcome']);
        assert.deepEqual(view.roots.map((root) => root.name), [
            'accumulator',
            'context',
            'index',
            'inputs',
            'item',
            'iteration',
            'run',
            'session',
            'steps',
        ]);
        const plan = view.steps[0];
        assert.equal(plan?.conditional, false);
        assert.equal(plan?.output.contractId, PLAN_CONTRACT);
        assert.deepEqual(
            plan?.output.fields.map((field) => field.name),
            ['label', 'total'],
        );
        const gate = view.steps[1];
        assert.equal(gate?.conditional, true);
        assert.equal(gate?.producesContractId, GATE_CONTRACT);
        assert.deepEqual(
            gate?.expressions.map((expression) => expression.slot),
            ['when', 'assert[0].items[0]', 'value'],
        );

        const detailed = captureExplain([...base, '--step', 'gate']);
        assert.equal(detailed.exitCode, 0, detailed.stderr);
        assert.match(detailed.stdout, /^workflow {3}dev-tools-example · step gate/u);
        assert.match(detailed.stdout, /roots visible to this step/u);
        assert.match(detailed.stdout, /steps visible before this one/u);
        assert.match(detailed.stdout, /steps\.plan\.output/u);
        assert.match(detailed.stdout, /expressions\n {9}when \(expression\)/u);

        const unknownStep = captureExplain([...base, '--step', 'nope']);
        assert.equal(unknownStep.exitCode, 1);
        assert.match(unknownStep.stderr, /has no step "nope"/u);

        const unknownWorkflow = captureExplain([
            '--root',
            catalogRoot,
            '--workflow',
            'not-there',
        ]);
        assert.equal(unknownWorkflow.exitCode, 1);
        assert.match(unknownWorkflow.stderr, /is not in the catalog/u);
    } finally {
        rmSync(baseDir, {recursive: true, force: true});
    }
});

async function captureEval(args: string[]): Promise<CapturedCliRun> {
    const captured = beginCapture();
    try {
        const exitCode = await runWorkflowEvalCli(args);
        return {exitCode, ...captured.read()};
    } finally {
        captured.restore();
    }
}

function captureExplain(args: string[]): CapturedCliRun {
    const captured = beginCapture();
    try {
        const exitCode = runWorkflowExplainCli(args);
        return {exitCode, ...captured.read()};
    } finally {
        captured.restore();
    }
}

function beginCapture(): {
    read: () => {stdout: string; stderr: string};
    restore: () => void;
} {
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    let stdout = '';
    let stderr = '';
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        if (typeof chunk !== 'string') return originalStdoutWrite.call(process.stdout, chunk);
        stdout += chunkText(chunk);
        return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        if (typeof chunk !== 'string') return originalStderrWrite.call(process.stderr, chunk);
        stderr += chunkText(chunk);
        return true;
    }) as typeof process.stderr.write;
    return {
        read: () => ({stdout, stderr}),
        restore: () => {
            process.stdout.write = originalStdoutWrite;
            process.stderr.write = originalStderrWrite;
        },
    };
}

function chunkText(chunk: string | Uint8Array): string {
    return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}

function writeDevToolsPackage(packageRoot: string): void {
    const workflowDirectory = path.join(packageRoot, 'workflows', 'example');
    mkdirSync(workflowDirectory, {recursive: true});
    writeFileSync(
        path.join(workflowDirectory, 'workflow.yaml'),
        [
            'dslVersion: 3',
            'name: dev-tools-example',
            `inputSchema: ${INPUT_CONTRACT}`,
            `outputSchema: ${OUTPUT_CONTRACT}`,
            'steps:',
            '  plan:',
            '    value:',
            "      total: ${double(size(inputs.items))}",
            '      label: ${inputs.label}',
            `    outputSchema: ${PLAN_CONTRACT}`,
            '  gate:',
            "    when: ${(steps.plan.output.total > 0)}",
            '    assert:',
            '      - message: The plan must not be empty.',
            '        items:',
            "          - ${(steps.plan.output.total > 0)}",
            '    value:',
            '      ok: true',
            `    outputSchema: ${GATE_CONTRACT}`,
            '  outcome:',
            '    value:',
            '      summary: ${steps.plan.output.label}',
            '      count: ${steps.plan.output.total}',
            `    outputSchema: ${OUTPUT_CONTRACT}`,
            'returns: ${steps.outcome.output}',
            '',
        ].join('\n'),
        'utf8',
    );
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/workflows-dev-tools',
        workflowsDirectory: 'workflows',
        contributionExpression: `{
          contracts: getSchemas({
            DevToolsInputContract: defineContract(
              ${JSON.stringify(INPUT_CONTRACT)},
              z.object({
                items: z.array(z.string()),
                label: z.string(),
              }).strict(),
            ),
            DevToolsPlanContract: defineContract(
              ${JSON.stringify(PLAN_CONTRACT)},
              z.object({total: z.number(), label: z.string()}).strict(),
            ),
            DevToolsGateContract: defineContract(
              ${JSON.stringify(GATE_CONTRACT)},
              z.object({ok: z.literal(true)}).strict(),
            ),
            DevToolsOutputContract: defineContract(
              ${JSON.stringify(OUTPUT_CONTRACT)},
              z.object({summary: z.string(), count: z.number()}).strict(),
            ),
          }),
        }`,
    });
}

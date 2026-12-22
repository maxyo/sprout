import path from 'node:path';
import {
    errorMessage,
    loadWorkflowDevCatalog,
    readWorkflowDevFixture,
    requireWorkflowDevRecord,
    selectWorkflowDevTarget,
} from './workflow-dev-catalog';
import {
    buildWorkflowEvalScope,
    evaluateWorkflowDevExpression,
    evaluateWorkflowStepExpressions,
    type WorkflowEvalResult,
} from './workflow-eval';

type CliOptions = {
    rootDir: string;
    builtInAgentsPath: string;
    workflowName: string;
    inputsFile: string;
    stepsFile: string | null;
    rootsFile: string | null;
    mode: Readonly<{kind: 'step'; stepId: string} | {kind: 'expr'; source: string}>;
};

const USAGE = 'Usage: workflow:eval -- --workflow <name> --inputs <file.json|yaml> '
    + '[--steps <file>] [--roots <file>] (--step <id> | --expr \'<javascript>\') '
    + '[--root <dir>] [--agents-root <dir>]';

export async function runWorkflowEvalCli(args: string[]): Promise<number> {
    let options: CliOptions;
    try {
        options = parseCliOptions(args);
    } catch (error) {
        process.stderr.write(`${errorMessage(error)}\n${USAGE}\n`);
        return 1;
    }

    try {
        const loaded = loadWorkflowDevCatalog({
            rootDir: options.rootDir,
            builtInAgentsPath: options.builtInAgentsPath,
        });
        const target = selectWorkflowDevTarget(loaded, options.workflowName);
        const scope = buildWorkflowEvalScope(target, {
            inputs: readWorkflowDevFixture(options.inputsFile),
            ...(options.stepsFile === null ? {} : {
                steps: requireWorkflowDevRecord(
                    readWorkflowDevFixture(options.stepsFile),
                    'Step fixture',
                ),
            }),
            ...(options.rootsFile === null ? {} : {
                roots: requireWorkflowDevRecord(
                    readWorkflowDevFixture(options.rootsFile),
                    'Locals fixture',
                ),
            }),
        });
        const result: WorkflowEvalResult = options.mode.kind === 'step'
            ? await evaluateWorkflowStepExpressions(target, scope, options.mode.stepId)
            : evaluateWorkflowDevExpression(target, scope, options.mode.source);
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
    } catch (error) {
        process.stderr.write(`${errorMessage(error)}\n`);
        return 1;
    }
}

function parseCliOptions(args: string[]): CliOptions {
    let rootDir = path.resolve('packages');
    let builtInAgentsPath = path.resolve('agents');
    let workflowName: string | null = null;
    let inputsFile: string | null = null;
    let stepsFile: string | null = null;
    let rootsFile: string | null = null;
    let stepId: string | null = null;
    let source: string | null = null;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--workflow') {
            workflowName = requireOptionValue(args, index, '--workflow');
            index += 1;
            continue;
        }
        if (argument === '--inputs') {
            inputsFile = requireOptionValue(args, index, '--inputs');
            index += 1;
            continue;
        }
        if (argument === '--steps') {
            stepsFile = requireOptionValue(args, index, '--steps');
            index += 1;
            continue;
        }
        if (argument === '--roots') {
            rootsFile = requireOptionValue(args, index, '--roots');
            index += 1;
            continue;
        }
        if (argument === '--step') {
            stepId = requireOptionValue(args, index, '--step');
            index += 1;
            continue;
        }
        if (argument === '--expr') {
            source = requireExpressionValue(args, index);
            index += 1;
            continue;
        }
        if (argument === '--root') {
            rootDir = path.resolve(requireOptionValue(args, index, '--root'));
            index += 1;
            continue;
        }
        if (argument === '--agents-root') {
            builtInAgentsPath = path.resolve(
                requireOptionValue(args, index, '--agents-root'),
            );
            index += 1;
            continue;
        }
        throw new Error(`Unknown argument: ${argument}`);
    }
    if (workflowName === null) throw new Error('--workflow is required');
    if (inputsFile === null) throw new Error('--inputs is required');
    if ((stepId === null) === (source === null)) {
        throw new Error('exactly one of --step or --expr is required');
    }
    return {
        rootDir,
        builtInAgentsPath,
        workflowName,
        inputsFile,
        stepsFile,
        rootsFile,
        mode: stepId === null
            ? {kind: 'expr', source: source ?? ''}
            : {kind: 'step', stepId},
    };
}

function requireOptionValue(args: string[], index: number, option: string): string {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
    return value;
}

/** An expression may legitimately start with `--`, so only emptiness is fatal. */
function requireExpressionValue(args: string[], index: number): string {
    const value = args[index + 1];
    if (!value || value.trim().length === 0) throw new Error('--expr requires a value');
    return value;
}

if (require.main === module) {
    void runWorkflowEvalCli(process.argv.slice(2)).then((exitCode) => {
        process.exitCode = exitCode;
    });
}

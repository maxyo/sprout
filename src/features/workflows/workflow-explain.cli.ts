import path from 'node:path';
import {createWorkflowScriptTypeView} from './workflow-script-type-view';
import {
    errorMessage,
    loadWorkflowDevCatalog,
    selectWorkflowDevTarget,
} from './workflow-dev-catalog';
import {
    buildWorkflowExplainView,
    renderWorkflowExplainStepText,
    renderWorkflowExplainText,
    selectWorkflowExplainStep,
} from './workflow-explain';

type CliOptions = {
    rootDir: string;
    builtInAgentsPath: string;
    workflowName: string;
    stepId: string | null;
    json: boolean;
};

const USAGE = 'Usage: workflow:explain -- --workflow <name> [--step <id>] [--json] '
    + '[--root <dir>] [--agents-root <dir>]';

export function runWorkflowExplainCli(args: string[]): number {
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
        const view = buildWorkflowExplainView(target);
        if (options.stepId === null) {
            process.stdout.write(options.json
                ? `${JSON.stringify(view, null, 2)}\n`
                : renderWorkflowExplainText(view));
            return 0;
        }
        const step = selectWorkflowExplainStep(view, options.stepId);
        process.stdout.write(options.json
            ? `${JSON.stringify({
                workflow: view.name,
                environmentDigest: view.environmentDigest,
                roots: view.roots,
                precedingSteps: view.steps
                    .slice(0, view.steps.findIndex((entry) => entry.id === step.id))
                    .map((entry) => ({
                        id: entry.id,
                        output: entry.output,
                        nullable: entry.conditional,
                    })),
                step,
            }, null, 2)}\n`
            : renderWorkflowExplainStepText(
                view,
                step,
                createWorkflowScriptTypeView(target.environment),
            ));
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
    let stepId: string | null = null;
    let json = false;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--json') {
            json = true;
            continue;
        }
        if (argument === '--workflow') {
            workflowName = requireOptionValue(args, index, '--workflow');
            index += 1;
            continue;
        }
        if (argument === '--step') {
            stepId = requireOptionValue(args, index, '--step');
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
    return {rootDir, builtInAgentsPath, workflowName, stepId, json};
}

function requireOptionValue(args: string[], index: number, option: string): string {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
    return value;
}

if (require.main === module) {
    process.exitCode = runWorkflowExplainCli(process.argv.slice(2));
}

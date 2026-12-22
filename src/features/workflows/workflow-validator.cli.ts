import path from 'node:path';
import {validateWorkflowPackageCatalog} from './workflow-package-catalog-validator';

type CliOptions = {
    rootDir: string;
    builtInAgentsPath: string;
};

export function runWorkflowValidatorCli(args: string[]): number {
    let options: CliOptions;
    try {
        options = parseCliOptions(args);
    } catch (error) {
        process.stderr.write(`${errorMessage(error)}\n`);
        return 1;
    }

    try {
        const result = validateWorkflowPackageCatalog(options.rootDir, {
            builtInAgentsPath: options.builtInAgentsPath,
        });
        process.stdout.write(
            `Summary: ${result.catalog.packages.length} packages, `
            + `${result.catalog.workflows.length} workflows, `
            + `${result.catalog.contracts.length} contracts, `
            + `${result.catalog.integrations.length} integrations validated; `
            + `catalog ${result.catalog.catalogSnapshotHash}.\n`,
        );
        return 0;
    } catch (error) {
        process.stderr.write(`${errorMessage(error)}\n`);
        return 1;
    }
}

function parseCliOptions(args: string[]): CliOptions {
    let rootDir = path.resolve('packages');
    let builtInAgentsPath = path.resolve('agents');
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--summary-only') {
            continue;
        }
        if (argument === '--root') {
            const value = requireOptionValue(args, index, '--root');
            rootDir = path.resolve(value);
            index += 1;
            continue;
        }
        if (argument === '--agents-root') {
            const value = requireOptionValue(args, index, '--agents-root');
            builtInAgentsPath = path.resolve(value);
            index += 1;
            continue;
        }
        throw new Error(`Unknown argument: ${argument}`);
    }
    return {rootDir, builtInAgentsPath};
}

function requireOptionValue(args: string[], index: number, option: string): string {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
    return value;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

if (require.main === module) {
    process.exitCode = runWorkflowValidatorCli(process.argv.slice(2));
}

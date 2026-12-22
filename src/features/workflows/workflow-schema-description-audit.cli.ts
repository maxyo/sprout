import path from 'node:path';
import {
    auditWorkflowPackageSchemaDescriptions,
    type WorkflowPackageSchemaDescriptionAuditResult,
} from './workflow-package-schema-description-audit';

type CliOptions = {
    rootDir: string;
    summaryOnly: boolean;
    includeSemanticFindings: boolean;
    strictSemantic: boolean;
};

export function runWorkflowSchemaDescriptionAuditCli(args: string[]): number {
    let options: CliOptions;
    try {
        options = parseCliOptions(args);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }

    let result: WorkflowPackageSchemaDescriptionAuditResult;
    try {
        result = auditWorkflowPackageSchemaDescriptions(options.rootDir);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }

    if (!options.summaryOnly) {
        for (const finding of result.findings) {
            process.stdout.write(
                `${finding.packageName}@${finding.packageVersion} `
                + `${finding.contractId} (${finding.sourcePath}) `
                + `${finding.path}: ${finding.summary}\n`,
            );
        }
        if (options.includeSemanticFindings) {
            for (const finding of result.qualityFindings) {
                process.stdout.write(
                    `${finding.packageName}@${finding.packageVersion} `
                    + `${finding.contractId} (${finding.sourcePath}) ${finding.path}: `
                    + `${finding.summary} [${finding.rule}] ${finding.description}\n`,
                );
            }
        }
    }
    writeSummary(result);
    return options.strictSemantic && result.genericDescriptionCount > 0 ? 1 : 0;
}

function parseCliOptions(args: string[]): CliOptions {
    let rootDir = path.resolve('packages');
    let summaryOnly = false;
    let includeSemanticFindings = false;
    let strictSemantic = false;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--summary-only') {
            summaryOnly = true;
            continue;
        }
        if (argument === '--semantic') {
            includeSemanticFindings = true;
            continue;
        }
        if (argument === '--strict-semantic') {
            includeSemanticFindings = true;
            strictSemantic = true;
            continue;
        }
        if (argument === '--root') {
            const value = args[index + 1];
            if (!value) throw new Error('--root requires a directory path');
            rootDir = path.resolve(value);
            index += 1;
            continue;
        }
        throw new Error(`Unknown argument: ${argument}`);
    }
    return {rootDir, summaryOnly, includeSemanticFindings, strictSemantic};
}

function writeSummary(result: WorkflowPackageSchemaDescriptionAuditResult): void {
    process.stdout.write(
        `Summary: ${result.packageCount} packages, ${result.workflowCount} workflows, `
        + `${result.contractCount} contract schemas loaded; `
        + `${result.missingDescriptionCount}/${result.propertyCount} property schemas lack descriptions; `
        + `${result.genericDescriptionCount}/${result.propertyCount} descriptions are template-like; `
        + `catalog ${result.catalogSnapshotHash}.\n`,
    );
    for (const contract of result.contracts.filter((entry) =>
        entry.missingDescriptionCount > 0 || entry.genericDescriptionCount > 0
    )) {
        process.stdout.write(
            `  ${contract.packageName}@${contract.packageVersion} ${contract.contractId} `
            + `(${contract.sourcePath}): ${contract.missingDescriptionCount}/`
            + `${contract.propertyCount} missing; ${contract.genericDescriptionCount}/`
            + `${contract.propertyCount} template-like\n`,
        );
    }
    process.stdout.write(
        'Audit mode is read-only; --strict-semantic fails on template-like descriptions.\n',
    );
}

if (require.main === module) {
    process.exitCode = runWorkflowSchemaDescriptionAuditCli(process.argv.slice(2));
}

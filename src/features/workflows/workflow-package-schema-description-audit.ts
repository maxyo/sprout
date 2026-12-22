import {
    validateWorkflowPackageCatalog,
    type WorkflowPackageCatalogMode,
} from './workflow-package-catalog-validator';
import {
    findMissingWorkflowSchemaPropertyDescriptions,
    GENERIC_SCHEMA_DESCRIPTION_SUMMARY,
    MISSING_SCHEMA_DESCRIPTION_SUMMARY,
    type WorkflowJsonSchema,
    type WorkflowSchemaDescriptionQualityRule,
} from './workflow-schema-description-traversal';

export type WorkflowPackageSchemaDescriptionFinding = {
    packageName: string;
    packageVersion: string;
    contractId: string;
    sourcePath: string;
    path: string;
    summary: string;
};

export type WorkflowPackageSchemaDescriptionQualityFinding =
    WorkflowPackageSchemaDescriptionFinding & {
        description: string;
        rule: WorkflowSchemaDescriptionQualityRule;
    };

export type WorkflowPackageSchemaDescriptionContractSummary = {
    packageName: string;
    packageVersion: string;
    contractId: string;
    sourcePath: string;
    propertyCount: number;
    missingDescriptionCount: number;
    genericDescriptionCount: number;
};

export type WorkflowPackageSchemaDescriptionAuditResult = {
    rootDir: string;
    mode: WorkflowPackageCatalogMode;
    catalogSnapshotHash: string;
    packageCount: number;
    workflowCount: number;
    contractCount: number;
    propertyCount: number;
    missingDescriptionCount: number;
    genericDescriptionCount: number;
    findings: WorkflowPackageSchemaDescriptionFinding[];
    qualityFindings: WorkflowPackageSchemaDescriptionQualityFinding[];
    contracts: WorkflowPackageSchemaDescriptionContractSummary[];
};

export function auditWorkflowPackageSchemaDescriptions(
    rootDir: string,
): WorkflowPackageSchemaDescriptionAuditResult {
    const validated = validateWorkflowPackageCatalog(rootDir);
    const referenceDocuments = new Map(validated.catalog.contracts.map((contract) => [
        contract.contractId,
        contract.schema as WorkflowJsonSchema,
    ]));
    const findings: WorkflowPackageSchemaDescriptionFinding[] = [];
    const qualityFindings: WorkflowPackageSchemaDescriptionQualityFinding[] = [];
    const contracts: WorkflowPackageSchemaDescriptionContractSummary[] = [];
    let propertyCount = 0;

    for (const contract of validated.catalog.contracts) {
        const traversal = findMissingWorkflowSchemaPropertyDescriptions(
            contract.schema as WorkflowJsonSchema,
            '$',
            referenceDocuments,
        );
        propertyCount += traversal.propertyCount;
        const identity = {
            packageName: contract.packageName,
            packageVersion: contract.packageVersion,
            contractId: contract.contractId,
            sourcePath: contract.relativePath,
        };
        findings.push(...traversal.missingPaths.map((missingPath) => ({
            ...identity,
            path: missingPath,
            summary: MISSING_SCHEMA_DESCRIPTION_SUMMARY,
        })));
        qualityFindings.push(...traversal.genericDescriptions.map((generic) => ({
            ...identity,
            path: generic.path,
            summary: GENERIC_SCHEMA_DESCRIPTION_SUMMARY,
            description: generic.description,
            rule: generic.rule,
        })));
        contracts.push({
            ...identity,
            propertyCount: traversal.propertyCount,
            missingDescriptionCount: traversal.missingPaths.length,
            genericDescriptionCount: traversal.genericDescriptions.length,
        });
    }

    return {
        rootDir: validated.rootDir,
        mode: validated.mode,
        catalogSnapshotHash: validated.catalog.catalogSnapshotHash,
        packageCount: validated.catalog.packages.length,
        workflowCount: validated.catalog.workflows.length,
        contractCount: validated.catalog.contracts.length,
        propertyCount,
        missingDescriptionCount: findings.length,
        genericDescriptionCount: qualityFindings.length,
        findings,
        qualityFindings,
        contracts,
    };
}

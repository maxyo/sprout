import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import type {
    WorkflowPackageInventoryFile,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {discoverWorkflowPackageCatalog} from '../../../src/features/workflows/workflow-package-catalog-validator';
import {
    EVAL_PROVIDERS,
    parseEvalCase,
    type EvalCase,
    type EvalProvider,
} from './case-schema';

const MAX_EVAL_CASE_BYTES = 1024 * 1024;
const MAX_WORKFLOW_INPUT_BYTES = 1024 * 1024;

export type EvalFilters = {
    cases: string[] | null;
    agents: string[] | null;
    providers: EvalProvider[] | null;
    suites: string[] | null;
    /** `EVAL_INCLUDE_PENDING=1`. See `EVAL_CASE_STATUSES` in `case-schema.ts`. */
    includePending: boolean;
};

export type ProjectEvalCatalogOptions = {
    readonly centralCasesDir: string;
    readonly workflowCatalogRoot: string;
    readonly filters: EvalFilters;
};

type EvalCaseSource = {
    readonly evalCase: EvalCase;
    readonly filePath: string;
};

const EVAL_CASE_SOURCE_META = Symbol('eval-case-source-meta');

export type EvalSubject = {
    kind: 'agent' | 'workflow' | 'dynamic_workflow';
    name: string;
};

export type EvalSubjectProvenanceOverride = {
    sourcePath: string | null;
    configHash: string | null;
};

type ColocatedCaseFile = {
    readonly filePath: string;
    readonly sourcePath: string;
    readonly displayPath: string;
    readonly sortKey: string;
    readonly packageRoot: string;
    readonly evalsRoot: string;
    readonly workflowName: string | undefined;
    readonly caseInventory: WorkflowPackageInventoryFile;
    readonly inventoryByRelativePath: ReadonlyMap<string, WorkflowPackageInventoryFile>;
};

const EvalCaseFilterSchema = z.string().regex(
    /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/,
    'must be a kebab-case eval case id, 3-50 chars, [a-z0-9-]',
);
const EvalAgentFilterSchema = z.string().regex(
    /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/,
    'must be a kebab-case agent name, 2-64 chars, [a-z0-9-]',
);
const EvalProviderFilterSchema = z.enum(EVAL_PROVIDERS);
const EvalSuiteFilterSchema = z.string().regex(
    /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/,
    'must be a kebab-case eval suite id, 3-50 chars, [a-z0-9-]',
);

export function readFilters(env: NodeJS.ProcessEnv): EvalFilters {
    return {
        cases: parseFilterList('EVAL_CASE', env.EVAL_CASE, EvalCaseFilterSchema),
        agents: parseFilterList('EVAL_AGENT', env.EVAL_AGENT, EvalAgentFilterSchema),
        providers: parseFilterList('EVAL_PROVIDER', env.EVAL_PROVIDER, EvalProviderFilterSchema),
        suites: parseFilterList('EVAL_SUITE', env.EVAL_SUITE, EvalSuiteFilterSchema),
        includePending: parseIncludePending(env.EVAL_INCLUDE_PENDING),
    };
}

/**
 * Only `1` opts in. A typo is rejected rather than read as false, because
 * silently running without the pending cases is indistinguishable from the
 * flag working.
 */
function parseIncludePending(raw: string | undefined): boolean {
    if (raw === undefined || raw === '' || raw === '0') return false;
    if (raw === '1') return true;
    throw new Error(`Invalid EVAL_INCLUDE_PENDING: expected "1" or "0", received "${raw}"`);
}

export function loadCases(casesDir: string, filters: EvalFilters): EvalCase[] {
    return selectCases(loadCentralAgentCases(casesDir), filters);
}

export function loadProjectEvalCases(options: ProjectEvalCatalogOptions): EvalCase[] {
    const sources = [
        ...loadCentralAgentCases(options.centralCasesDir),
        ...loadColocatedWorkflowCases(options.workflowCatalogRoot),
    ];
    return selectCases(sources, options.filters);
}

function loadCentralAgentCases(casesDir: string): EvalCaseSource[] {
    const files = fs.readdirSync(casesDir, {withFileTypes: true})
        .filter((entry) => entry.name.endsWith('.case.yaml'))
        .sort((left, right) => compareStrings(left.name, right.name));
    return files.map((entry) => {
        const caseFilePath = path.join(casesDir, entry.name);
        if (entry.isSymbolicLink() || !entry.isFile()) {
            throw new Error(`Central eval case must be a regular file: ${caseFilePath}`);
        }
        const evalCase = parseCaseFile(caseFilePath);
        if (evalCase.type === 'workflow') {
            throw new Error(
                `Workflow eval case "${evalCase.id}" must be colocated under its owning `
                + `workflow evals directory: ${caseFilePath}`,
            );
        }
        if (evalCase.type === 'dynamic_workflow') {
            attachEvalCaseSourceMeta(evalCase, {
                sourcePath: path.relative(process.cwd(), caseFilePath),
                configHash: hashFile(caseFilePath),
            });
        }
        return {evalCase, filePath: caseFilePath};
    });
}

function loadColocatedWorkflowCases(workflowCatalogRoot: string): EvalCaseSource[] {
    const discovery = discoverWorkflowPackageCatalog(workflowCatalogRoot);
    const workflowNames = discovery.discoveredPackages.flatMap((pkg) => pkg.workflows.map((workflow) => workflow.name));
    const files = discovery.discoveredPackages.flatMap((workflowPackage) =>
        [...workflowPackage.workflows.flatMap((workflow) => discoverWorkflowCaseFiles({
            catalogRoot: discovery.rootDir,
            packageRoot: workflowPackage.packageRoot,
            workflowName: workflow.name,
            workflowFilePath: workflow.realPath,
            inventory: workflowPackage.inventory,
        })), ...discoverWorkflowCaseFiles({
            catalogRoot: discovery.rootDir,
            packageRoot: workflowPackage.packageRoot,
            inventory: workflowPackage.inventory,
        })]
    ).sort((left, right) => compareStrings(left.sortKey, right.sortKey));

    return files.map((file) => ({
        evalCase: parseCaseFile(file.filePath, {
            workflowOwnerName: file.workflowName,
            ...(file.workflowName === undefined ? {packageWorkflowNames: workflowNames} : {}),
            loadCaseFile: (relativePath, field) => loadWorkflowCaseFile(file, relativePath, field),
        }, file.caseInventory),
        filePath: file.displayPath,
    }));
}

function discoverWorkflowCaseFiles(input: {
    readonly catalogRoot: string;
    readonly packageRoot: string;
    readonly workflowName?: string;
    readonly workflowFilePath?: string;
    readonly inventory: readonly WorkflowPackageInventoryFile[];
}): ColocatedCaseFile[] {
    if (input.workflowFilePath !== undefined) {
        assertPathWithin(input.packageRoot, input.workflowFilePath, 'workflow definition');
    }
    const evalsSourcePath = path.join(
        input.workflowFilePath === undefined ? input.packageRoot : path.dirname(input.workflowFilePath),
        'evals',
    );
    let evalsStats: fs.Stats;
    try {
        evalsStats = fs.lstatSync(evalsSourcePath);
    } catch (error) {
        if (isMissingPathError(error)) return [];
        throw fileError(`Cannot inspect workflow evals directory "${evalsSourcePath}"`, error);
    }
    const evalsRoot = resolveRealPath(
        evalsSourcePath,
        input.packageRoot,
        input.packageRoot,
        'workflow evals directory',
    );
    if (!fs.statSync(evalsRoot).isDirectory()) {
        throw new Error(`Workflow evals path is not a directory: ${evalsSourcePath}`);
    }
    if (!evalsStats.isDirectory() && !evalsStats.isSymbolicLink()) {
        throw new Error(`Workflow evals path is not a directory: ${evalsSourcePath}`);
    }

    const packageCatalogPath = normalizePath(path.relative(input.catalogRoot, input.packageRoot));
    const files: ColocatedCaseFile[] = [];
    const visitedDirectories = new Set<string>();
    const visitedFiles = new Set<string>();
    const inventoryByRelativePath = new Map(input.inventory.map((entry) => [
        entry.relativePath,
        entry,
    ]));

    const visit = (sourceDirectory: string): void => {
        const realDirectory = resolveRealPath(
            sourceDirectory,
            evalsRoot,
            input.packageRoot,
            'workflow evals directory entry',
        );
        if (!fs.statSync(realDirectory).isDirectory()) {
            throw new Error(`Workflow evals directory entry is not a directory: ${sourceDirectory}`);
        }
        if (visitedDirectories.has(realDirectory)) {
            throw new Error(
                `Workflow evals directory is reachable more than once: ${sourceDirectory}`,
            );
        }
        visitedDirectories.add(realDirectory);

        const entries = fs.readdirSync(sourceDirectory, {withFileTypes: true})
            .sort((left, right) => compareStrings(left.name, right.name));
        for (const entry of entries) {
            const sourcePath = path.join(sourceDirectory, entry.name);
            if (entry.isDirectory()) {
                visit(sourcePath);
                continue;
            }
            if (entry.isSymbolicLink()) {
                const realEntry = resolveRealPath(
                    sourcePath,
                    evalsRoot,
                    input.packageRoot,
                    'workflow evals symbolic link',
                );
                const stats = fs.statSync(realEntry);
                if (stats.isDirectory()) {
                    visit(sourcePath);
                    continue;
                }
                if (stats.isFile() && entry.name.endsWith('.case.yaml')) {
                    addFile(sourcePath, realEntry);
                }
                continue;
            }
            if (entry.isFile() && entry.name.endsWith('.case.yaml')) {
                addFile(sourcePath, resolveRealPath(
                    sourcePath,
                    evalsRoot,
                    input.packageRoot,
                    'workflow eval case',
                ));
            }
        }
    };

    const addFile = (sourcePath: string, realPath: string): void => {
        if (visitedFiles.has(realPath)) {
            throw new Error(`Workflow eval case is reachable more than once: ${sourcePath}`);
        }
        visitedFiles.add(realPath);
        const packageRelativePath = normalizePath(path.relative(input.packageRoot, sourcePath));
        const caseInventory = inventoryByRelativePath.get(packageRelativePath);
        if (caseInventory === undefined || caseInventory.realPath !== realPath) {
            throw new Error(
                `Workflow eval case is absent from the validated package inventory: ${sourcePath}`,
            );
        }
        const displayPath = path.join(input.packageRoot, packageRelativePath);
        files.push({
            filePath: realPath,
            sourcePath,
            displayPath,
            sortKey: `${packageCatalogPath}/${packageRelativePath}`,
            packageRoot: input.packageRoot,
            evalsRoot,
            workflowName: input.workflowName,
            caseInventory,
            inventoryByRelativePath,
        });
    };

    visit(evalsSourcePath);
    return files;
}

/**
 * Loads one data file a case file points at — `inputsFile`, a Jira fixture's
 * `propertiesFile` — under the same containment and inventory guarantees as the
 * case file itself. `field` only names the declaring field in error messages, so
 * the loader stays free of case-specific knowledge.
 */
function loadWorkflowCaseFile(
    file: ColocatedCaseFile,
    relativePath: string,
    field: string,
): unknown {
    const sourcePath = path.resolve(path.dirname(file.sourcePath), relativePath);
    const realPath = resolveRealPath(
        sourcePath,
        file.evalsRoot,
        file.packageRoot,
        `${field} "${relativePath}" for ${file.displayPath}`,
    );
    let stats: fs.Stats;
    try {
        stats = fs.statSync(realPath);
    } catch (error) {
        throw fileError(`Cannot inspect workflow eval ${field} "${sourcePath}"`, error);
    }
    if (!stats.isFile()) {
        throw new Error(`Workflow eval ${field} is not a file: ${sourcePath}`);
    }
    const packageRelativePath = normalizePath(path.relative(file.packageRoot, sourcePath));
    const inventoryFile = file.inventoryByRelativePath.get(packageRelativePath);
    if (inventoryFile === undefined || inventoryFile.realPath !== realPath) {
        throw new Error(
            `Workflow eval ${field} does not match the validated package inventory: `
            + `${sourcePath}`,
        );
    }
    return parseYamlFile(
        realPath,
        MAX_WORKFLOW_INPUT_BYTES,
        `workflow eval ${field}`,
        inventoryFile,
    );
}

function parseCaseFile(
    filePath: string,
    context?: Parameters<typeof parseEvalCase>[1],
    inventoryFile?: WorkflowPackageInventoryFile,
): EvalCase {
    try {
        return parseEvalCase(
            parseYamlFile(filePath, MAX_EVAL_CASE_BYTES, 'eval case', inventoryFile),
            context,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid eval case file ${filePath}: ${message}`);
    }
}

function parseYamlFile(
    filePath: string,
    maxBytes: number,
    kind: string,
    inventoryFile?: WorkflowPackageInventoryFile,
): unknown {
    let stats: fs.Stats;
    try {
        stats = fs.statSync(filePath);
    } catch (error) {
        throw fileError(`Cannot inspect ${kind} "${filePath}"`, error);
    }
    if (stats.size > maxBytes) {
        throw new Error(`${kind} exceeds ${maxBytes} bytes: ${filePath}`);
    }
    let sourceBytes: Buffer;
    try {
        sourceBytes = fs.readFileSync(filePath);
    } catch (error) {
        throw fileError(`Cannot read ${kind} "${filePath}"`, error);
    }
    if (sourceBytes.byteLength > maxBytes) {
        throw new Error(`${kind} exceeds ${maxBytes} bytes: ${filePath}`);
    }
    if (inventoryFile === undefined) {
        if (sourceBytes.byteLength !== stats.size) {
            throw new Error(`${kind} changed while being read: ${filePath}`);
        }
    } else {
        const digest = createHash('sha256').update(sourceBytes).digest('hex');
        if (
            sourceBytes.byteLength !== inventoryFile.sizeBytes
            || digest !== inventoryFile.sha256
        ) {
            throw new Error(
                `${kind} changed since workflow catalog validation: `
                + `${inventoryFile.relativePath}`,
            );
        }
    }
    const source = sourceBytes.toString('utf8');
    try {
        return loadYaml(source, {schema: JSON_SCHEMA});
    } catch (error) {
        throw fileError(`${kind} is not valid YAML or JSON: ${filePath}`, error);
    }
}

function selectCases(sources: readonly EvalCaseSource[], filters: EvalFilters): EvalCase[] {
    assertUniqueCaseIds(sources);
    // Every case is parsed above, so a pending case is still validated by the
    // offline catalog test; only selection drops it.
    const excludedPending = filters.includePending
        ? []
        : sources.map(({evalCase}) => evalCase).filter(({status}) => status === 'pending');
    const matchingCases = sources.map(({evalCase}) => evalCase)
        .filter((evalCase) => filters.includePending || evalCase.status !== 'pending')
        .filter((evalCase) => filters.cases === null || filters.cases.includes(evalCase.id))
        .filter((evalCase) => filters.suites === null
            || filters.suites.some((suite) => evalCase.suites.includes(suite)));
    const selected = matchingCases
        .map((evalCase) => applyMatrixFilters(evalCase, filters))
        .filter((evalCase): evalCase is EvalCase => evalCase !== null);
    assertFilterCoverage(filters, expandMatrix(selected), excludedPending);
    return selected;
}

function assertUniqueCaseIds(sources: readonly EvalCaseSource[]): void {
    const firstSourceById = new Map<string, string>();
    for (const source of sources) {
        const previous = firstSourceById.get(source.evalCase.id);
        if (previous !== undefined) {
            throw new Error(
                `Duplicate eval case id "${source.evalCase.id}": ${previous}, ${source.filePath}`,
            );
        }
        firstSourceById.set(source.evalCase.id, source.filePath);
    }
}

export type EvalCell = {
    evalCase: EvalCase;
    subject: EvalSubject;
    subjectProvenanceOverride?: EvalSubjectProvenanceOverride;
    provider: EvalProvider;
};

export function expandMatrix(cases: EvalCase[]): EvalCell[] {
    const cells: EvalCell[] = [];
    for (const evalCase of cases) {
        if (evalCase.type === 'workflow' || evalCase.type === 'dynamic_workflow') {
            for (const provider of evalCase.matrix.providers) {
                const subject: EvalSubject = evalCase.type === 'workflow'
                    ? {kind: 'workflow', name: evalCase.workflow.name}
                    : {kind: 'dynamic_workflow', name: 'assistant'};
                cells.push({
                    evalCase,
                    subject,
                    ...(evalCase.type === 'dynamic_workflow'
                        ? {subjectProvenanceOverride: getEvalCaseSourceMeta(evalCase)}
                        : {}),
                    provider,
                });
            }
            continue;
        }
        for (const agentName of evalCase.matrix.agents) {
            for (const provider of evalCase.matrix.providers) {
                cells.push({
                    evalCase,
                    subject: {kind: 'agent', name: agentName},
                    provider,
                });
            }
        }
    }
    return cells;
}

function applyMatrixFilters(evalCase: EvalCase, filters: EvalFilters): EvalCase | null {
    const providers = evalCase.matrix.providers.filter(
        (provider) => filters.providers === null || filters.providers.includes(provider),
    );
    if (providers.length === 0) return null;
    if (evalCase.type === 'workflow' || evalCase.type === 'dynamic_workflow') {
        if (filters.agents !== null) return null;
        return cloneEvalCaseWithMatrix(evalCase, {providers});
    }
    const agents = evalCase.matrix.agents.filter(
        (agent) => filters.agents === null || filters.agents.includes(agent),
    );
    return agents.length > 0
        ? cloneEvalCaseWithMatrix(evalCase, {agents, providers})
        : null;
}

function parseFilterList<T>(
    envName: string,
    value: string | undefined,
    itemSchema: z.ZodType<T>,
): T[] | null {
    if (value === undefined) return null;
    const values = value.split(',').map((item) => item.trim());
    const schema = z.array(itemSchema)
        .min(1)
        .refine((items) => new Set(items).size === items.length, 'must not contain duplicate values');
    const parsed = schema.safeParse(values);
    if (parsed.success) return parsed.data;
    const details = parsed.error.issues.map((issue) => {
        const item = typeof issue.path[0] === 'number' ? ` item ${issue.path[0] + 1}` : '';
        return `${item}: ${issue.message}`;
    }).join('; ');
    throw new Error(`Invalid ${envName}:${details}`);
}

function assertFilterCoverage(
    filters: EvalFilters,
    cells: EvalCell[],
    excludedPending: readonly EvalCase[],
): void {
    // A filter that named a pending case has to say so. Reporting it as "no
    // eval cells" would send the reader looking for a typo that is not there.
    assertPendingNotRequested(filters, excludedPending);
    assertRequestedValuesMatched(
        'EVAL_CASE',
        filters.cases,
        new Set(cells.map((cell) => cell.evalCase.id)),
    );
    assertRequestedValuesMatched(
        'EVAL_AGENT',
        filters.agents,
        new Set(cells
            .filter((cell) => cell.subject.kind === 'agent')
            .map((cell) => cell.subject.name)),
    );
    assertRequestedValuesMatched(
        'EVAL_PROVIDER',
        filters.providers,
        new Set(cells.map((cell) => cell.provider)),
    );
    assertRequestedValuesMatched(
        'EVAL_SUITE',
        filters.suites,
        new Set(cells.flatMap((cell) => cell.evalCase.suites)),
    );
    if (cells.length === 0) {
        throw new Error('No eval cells selected. Check the eval case catalog and filters.');
    }
}

function assertPendingNotRequested(
    filters: EvalFilters,
    excludedPending: readonly EvalCase[],
): void {
    if (excludedPending.length === 0) return;
    const requested = excludedPending.filter((evalCase) =>
        (filters.cases !== null && filters.cases.includes(evalCase.id))
        || (filters.suites !== null
            && filters.suites.some((suite) => evalCase.suites.includes(suite))));
    if (requested.length === 0) return;
    throw new Error(
        'Pending eval case(s) matched the requested filters but are excluded: '
        + `${requested.map(({id}) => id).join(', ')}. `
        + 'Set EVAL_INCLUDE_PENDING=1 to run them; they describe behaviour that '
        + 'does not exist yet and are expected to fail.',
    );
}

function assertRequestedValuesMatched(
    envName: string,
    requested: readonly string[] | null,
    matched: ReadonlySet<string>,
): void {
    if (requested === null) return;
    const unmatched = requested.filter((value) => !matched.has(value));
    if (unmatched.length === 0) return;
    throw new Error(
        `${envName} value(s) matched no eval cells after applying all filters: ${unmatched.join(', ')}`,
    );
}

function attachEvalCaseSourceMeta(
    evalCase: EvalCase,
    meta: EvalSubjectProvenanceOverride,
): void {
    Object.defineProperty(evalCase, EVAL_CASE_SOURCE_META, {
        value: meta,
        configurable: false,
        enumerable: false,
        writable: false,
    });
}

function getEvalCaseSourceMeta(
    evalCase: EvalCase,
): EvalSubjectProvenanceOverride | undefined {
    const record = evalCase as EvalCase & {[EVAL_CASE_SOURCE_META]?: EvalSubjectProvenanceOverride};
    return record[EVAL_CASE_SOURCE_META];
}

function hashFile(filePath: string): string {
    return `sha256:${createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}`;
}

function cloneEvalCaseWithMatrix<T extends EvalCase>(
    evalCase: T,
    matrix: T['matrix'],
): T {
    const cloned = {...evalCase, matrix};
    const meta = getEvalCaseSourceMeta(evalCase);
    if (meta !== undefined) attachEvalCaseSourceMeta(cloned, meta);
    return cloned;
}

function resolveRealPath(
    sourcePath: string,
    containmentRoot: string,
    packageRoot: string,
    kind: string,
): string {
    let realPath: string;
    try {
        realPath = fs.realpathSync(sourcePath);
    } catch (error) {
        throw fileError(`Cannot resolve ${kind} "${sourcePath}"`, error);
    }
    assertPathWithin(containmentRoot, realPath, kind);
    assertPathWithin(packageRoot, realPath, kind);
    return realPath;
}

function assertPathWithin(root: string, candidate: string, kind: string): void {
    const relativePath = path.relative(root, candidate);
    if (
        relativePath === ''
        || (!relativePath.startsWith(`..${path.sep}`)
            && relativePath !== '..'
            && !path.isAbsolute(relativePath))
    ) {
        return;
    }
    throw new Error(`${kind} escapes its allowed root: ${candidate}`);
}

function normalizePath(value: string): string {
    return value.split(path.sep).join('/');
}

function compareStrings(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function isMissingPathError(error: unknown): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function fileError(message: string, cause: unknown): Error {
    const details = cause instanceof Error ? cause.message : String(cause);
    return new Error(`${message}: ${details}`);
}

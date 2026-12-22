import {readFileSync} from 'node:fs';
import path from 'node:path';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import type {
    BuiltWorkflowCatalog,
    BuiltWorkflowCatalogWorkflow,
    WorkflowScriptEnvironmentObservation,
} from './catalog/workflow-catalog-builder';
import {
    validateWorkflowPackageCatalog,
} from './workflow-package-catalog-validator';
import {isRecord, type WorkflowValue} from './engine/common';
import {
    bundleWorkflowContractSchema,
    compileWorkflowJsonSchema,
    formatWorkflowJsonSchemaValidationError,
    type WorkflowContractSchemas,
} from './engine/json-schema-validation';
import {parseWorkflowZodContractValue} from './engine/runtime/workflow-zod-runtime-registry.service';
import type {ZodContractRegistry} from './engine/zod-contract-registry';
import type {
    WorkflowScriptTypeEnvironmentDescriptor,
} from './engine/workflow-script-type-environment';
import {createWorkflowScriptTypeEnvironmentDescriptor} from './engine/workflow-script-type-environment';
import {isHandledMutationNode, type CompiledWorkflowNode} from './engine/compiler';

/**
 * A read-only view of the catalog for developer tooling. It is the same
 * compilation path `workflow:validate` takes: no Nest runtime, no persistence,
 * no Tool dispatch. The JavaScript type environment is the one the compiler itself
 * built, handed over through `onWorkflowScriptEnvironment`.
 */
export type WorkflowDevCatalog = Readonly<{
    catalog: BuiltWorkflowCatalog;
    zodContracts: ZodContractRegistry;
    environments: ReadonlyMap<string, WorkflowScriptEnvironmentObservation>;
}>;

export type WorkflowDevContractSchema = Readonly<{
    contractId: string;
    schemaDigest: string;
    schema: Readonly<Record<string, unknown>>;
}>;

export type WorkflowDevTarget = Readonly<{
    workflow: BuiltWorkflowCatalogWorkflow;
    environment: WorkflowScriptTypeEnvironmentDescriptor;
    contracts: WorkflowContractSchemas;
    contractDigests: ReadonlyMap<string, string>;
    zodContracts: ZodContractRegistry;
    catalog: BuiltWorkflowCatalog;
}>;

export class WorkflowDevToolError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowDevToolError';
    }
}

export type WorkflowDevCatalogOptions = Readonly<{
    rootDir?: string;
    builtInAgentsPath?: string;
}>;

export function loadWorkflowDevCatalog(
    options: WorkflowDevCatalogOptions = {},
): WorkflowDevCatalog {
    const environments = new Map<string, WorkflowScriptEnvironmentObservation>();
    const validated = validateWorkflowPackageCatalog(
        options.rootDir ?? path.resolve('packages'),
        {
            builtInAgentsPath: options.builtInAgentsPath ?? path.resolve('agents'),
            onWorkflowScriptEnvironment: (observation) => {
                environments.set(observation.workflowName, observation);
            },
        },
    );
    return Object.freeze({
        catalog: validated.catalog,
        zodContracts: validated.packageRegistries.zodContracts,
        environments,
    });
}

const EMPTY_SCRIPT_ENVIRONMENT = createWorkflowScriptTypeEnvironmentDescriptor({
    namedTypes: [],
    variables: [],
});

export function selectWorkflowDevTarget(
    loaded: WorkflowDevCatalog,
    workflowName: string,
): WorkflowDevTarget {
    const workflow = loaded.catalog.workflows
        .find((entry) => entry.name === workflowName);
    if (workflow === undefined) {
        const available = loaded.catalog.workflows
            .filter((entry) => entry.entrypoint)
            .map((entry) => entry.name)
            .sort();
        throw new WorkflowDevToolError(
            `Workflow "${workflowName}" is not in the catalog. `
            + `Entrypoint workflows: ${available.join(', ')}.`,
        );
    }
    const contracts: Record<string, Readonly<Record<string, unknown>>> =
        Object.create(null) as Record<string, Readonly<Record<string, unknown>>>;
    const contractDigests = new Map<string, string>();
    for (const contract of loaded.catalog.contracts) {
        contracts[contract.contractId] = contract.schema;
        contractDigests.set(contract.contractId, contract.schemaDigest);
    }
    for (const engineContract of workflow.engineContracts) {
        contracts[engineContract.contractId] = engineContract.jsonSchema;
        contractDigests.set(engineContract.contractId, engineContract.schemaDigest);
    }
    return Object.freeze({
        workflow,
        environment: loaded.environments.get(workflowName)?.descriptor
            ?? EMPTY_SCRIPT_ENVIRONMENT,
        contracts,
        contractDigests,
        zodContracts: loaded.zodContracts,
        catalog: loaded.catalog,
    });
}

/**
 * The same two-stage boundary a run crosses: JSON Schema first (so defaults and
 * schema-level normalization apply), then the exact live Zod contract.
 */
export function normalizeWorkflowDevContractValue(
    target: WorkflowDevTarget,
    contractId: string,
    value: unknown,
    label: string,
): WorkflowValue {
    const schemaDigest = target.contractDigests.get(contractId);
    if (schemaDigest === undefined) {
        throw new WorkflowDevToolError(
            `${label} contract "${contractId}" is not available in this catalog.`,
        );
    }
    let bundled: Readonly<Record<string, unknown>>;
    try {
        bundled = bundleWorkflowContractSchema(contractId, target.contracts);
    } catch (error) {
        throw new WorkflowDevToolError(
            `${label} contract "${contractId}" cannot be bundled: ${errorMessage(error)}`,
            error,
        );
    }
    const compiled = compileWorkflowJsonSchema(bundled);
    const parsed = compiled.safeParse(value);
    if (!parsed.success) {
        throw new WorkflowDevToolError(
            `${label} does not match contract "${contractId}": `
            + formatWorkflowJsonSchemaValidationError(parsed.error),
        );
    }
    try {
        return parseWorkflowZodContractValue(
            target.zodContracts,
            {contractId, schemaDigest},
            parsed.data,
            label,
        );
    } catch (error) {
        throw new WorkflowDevToolError(errorMessage(error), error);
    }
}

/**
 * The contract a step's `steps.<id>.output` is typed by, resolved exactly the
 * way the catalog builder resolves it when it assembles the JavaScript environment.
 * `null` means the producer has no single exact contract (branch routing,
 * question sets) or wraps one (forEach, repeat).
 */
export type WorkflowDevStepOutputBinding =
    | Readonly<{kind: 'contract'; contractId: string}>
    | Readonly<{kind: 'forEach'; itemContractId: string}>
    | Readonly<{kind: 'repeat'; accumulatorContractId: string}>
    | Readonly<{kind: 'opaque'}>;

export function resolveWorkflowDevStepOutputBinding(
    target: WorkflowDevTarget,
    node: CompiledWorkflowNode,
): WorkflowDevStepOutputBinding {
    const definition = node.definition;
    if (node.kind === 'tool' && node.toolDescriptor?.effect === 'mutation') {
        return {kind: 'contract', contractId: node.toolDescriptor.output.contractId};
    }
    if ('outputSchema' in definition && definition.outputSchema !== undefined) {
        return {kind: 'contract', contractId: definition.outputSchema};
    }
    if ('workflow' in definition) {
        return {
            kind: 'contract',
            contractId: childWorkflowOutputContract(target, definition.workflow),
        };
    }
    if ('forEach' in definition) {
        return {
            kind: 'forEach',
            itemContractId: childWorkflowOutputContract(target, definition.forEach.workflow),
        };
    }
    if ('repeat' in definition) {
        return {
            kind: 'repeat',
            accumulatorContractId: childWorkflowOutputContract(
                target,
                definition.repeat.workflow,
            ),
        };
    }
    return {kind: 'opaque'};
}

function childWorkflowOutputContract(
    target: WorkflowDevTarget,
    workflowName: string,
): string {
    const child = target.catalog.workflows
        .find((entry) => entry.name === workflowName);
    if (child === undefined) {
        throw new WorkflowDevToolError(
            `Child workflow "${workflowName}" is not in the catalog.`,
        );
    }
    return child.graph.outputSchema;
}

/**
 * A step has a nullable output in the JavaScript environment when it
 * declares `when`, is the target of a branch, or is a mutation Tool that
 * returns on failure. Mirrors the compiler's own rule.
 */
export function collectConditionalWorkflowDevSteps(
    workflow: BuiltWorkflowCatalogWorkflow,
): ReadonlySet<string> {
    const conditional = new Set<string>();
    for (const node of workflow.graph.nodes) {
        const definition = node.definition;
        if (
            ('when' in definition && definition.when !== undefined)
            || ('questionSet' in definition && definition.questionSet.when !== undefined)
            || isHandledMutationNode(node)
        ) {
            conditional.add(node.id);
        }
        if (!('branch' in definition)) continue;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
        ]) {
            if ('step' in target) conditional.add(target.step);
        }
    }
    return conditional;
}

/** Kahn order over the compiled edges, declaration ordinal as the tiebreak. */
export function topologicalWorkflowDevSteps(
    workflow: BuiltWorkflowCatalogWorkflow,
): readonly CompiledWorkflowNode[] {
    const nodesById = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
    const remaining = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const node of workflow.graph.nodes) remaining.set(node.id, 0);
    for (const edge of workflow.graph.edges) {
        remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
        dependents.set(edge.from, [...(dependents.get(edge.from) ?? []), edge.to]);
    }
    const ready = [...remaining]
        .filter(([, count]) => count === 0)
        .map(([id]) => id);
    const ordered: CompiledWorkflowNode[] = [];
    const byOrdinal = (left: string, right: string): number =>
        (nodesById.get(left)?.ordinal ?? 0) - (nodesById.get(right)?.ordinal ?? 0);
    while (ready.length > 0) {
        ready.sort(byOrdinal);
        const nextId = ready.shift();
        if (nextId === undefined) break;
        const next = nodesById.get(nextId);
        if (next !== undefined) ordered.push(next);
        for (const dependent of dependents.get(nextId) ?? []) {
            const count = (remaining.get(dependent) ?? 1) - 1;
            remaining.set(dependent, count);
            if (count === 0) ready.push(dependent);
        }
    }
    if (ordered.length === workflow.graph.nodes.length) return ordered;
    const seen = new Set(ordered.map((node) => node.id));
    return [
        ...ordered,
        ...workflow.graph.nodes.filter((node) => !seen.has(node.id)),
    ];
}

export function readWorkflowDevFixture(filePath: string): unknown {
    const resolved = path.resolve(filePath);
    let source: string;
    try {
        source = readFileSync(resolved, 'utf8');
    } catch (error) {
        throw new WorkflowDevToolError(
            `Cannot read fixture: ${resolved}`,
            error,
        );
    }
    const extension = path.extname(resolved).toLowerCase();
    try {
        if (extension === '.json') return JSON.parse(source) as unknown;
        if (extension === '.yaml' || extension === '.yml') {
            return loadYaml(source, {schema: JSON_SCHEMA, filename: resolved});
        }
    } catch (error) {
        throw new WorkflowDevToolError(
            `Cannot parse fixture ${resolved}: ${errorMessage(error)}`,
            error,
        );
    }
    throw new WorkflowDevToolError(
        `Fixture ${resolved} must be .json, .yaml, or .yml.`,
    );
}

export function requireWorkflowDevRecord(
    value: unknown,
    label: string,
): Readonly<Record<string, unknown>> {
    if (isRecord(value)) return value;
    throw new WorkflowDevToolError(`${label} must be a JSON object.`);
}

export function errorMessage(error: unknown): string {
    if (!(error instanceof Error)) return String(error);
    const cause = (error as Error & {cause?: unknown}).cause;
    const causeMessage = cause instanceof Error
        && !error.message.includes(cause.message)
        ? `: ${cause.message}`
        : '';
    return `${error.message}${causeMessage}`;
}

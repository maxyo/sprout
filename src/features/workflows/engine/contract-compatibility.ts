import ts from 'typescript';
import {z} from 'zod';
import {MemoryDeliveryArtifactsSchema} from '../../../shared/contracts/memory-delivery';
import {checkWorkflowScriptCode, createWorkflowScriptTypeEnvironmentDescriptor, inspectWorkflowScriptType, WORKFLOW_SCRIPT_HELPER_DECLARATIONS} from './workflow-script-type-environment';
import {
    ContractIdSchema,
    isRecord,
    stableJson,
    stableSha256,
    type WorkflowValue,
} from './common';
import type {CompiledWorkflowGraph, CompiledWorkflowNode} from './compiled-workflow';
import {
    isWorkflowValueSelect,
    WORKFLOW_INLINE_CONTRACT_ID_PREFIX,
    workflowAssertionMessageExpression,
    type WorkflowSelectableValue,
    type WorkflowStep,
    type WorkflowValueSelectRow,
    type WorkflowWith,
} from './dsl';
import {
    extractWorkflowExpressions,
    parseWorkflowExpression,
} from './expression';
import {
    compileWorkflowJsonSchema,
    createWorkflowContractSchemaCompilationRegistry,
} from './json-schema-validation';
import {parseWorkflowPartialOutcomeJsonPath} from './partial-outcome-path';

type JsonSchema = boolean | Readonly<Record<string, unknown>>;

type StaticType =
    | {readonly kind: 'unknown'; readonly reason: string}
    | {readonly kind: 'never'}
    | {readonly kind: 'null'}
    | {
        readonly kind: 'literal';
        readonly value: null | boolean | number | string;
    }
    | {readonly kind: 'boolean'}
    | {readonly kind: 'integer'}
    | {readonly kind: 'number'}
    | {readonly kind: 'string'}
    | {
        readonly kind: 'array';
        readonly items: StaticType;
        readonly minItems: number;
    }
    | {
        readonly kind: 'object';
        readonly properties: ReadonlyMap<string, StaticProperty>;
        readonly additional: StaticType | null;
    }
    | {
        readonly kind: 'union';
        readonly variants: readonly StaticType[];
    }
    | {
        readonly kind: 'oneOf';
        readonly variants: readonly StaticType[];
    }
    | {
        readonly kind: 'constrained';
        readonly base: StaticType;
        readonly assertions: Readonly<Record<string, unknown>>;
        readonly assertionKey: string;
    };

type StaticProperty = {
    readonly type: StaticType;
    readonly required: boolean;
    readonly defaulted: boolean;
};

type InferredValue = {
    readonly type: StaticType;
    readonly present: boolean;
    readonly producer: string | null;
    readonly propertyProducers: ReadonlyMap<string, string>;
};

type TypeMismatch = {
    readonly path: readonly string[];
    readonly reason: string;
};

type WorkflowDefinition = {
    readonly name: string;
    readonly graph: Pick<CompiledWorkflowGraph, 'name' | 'inputSchema' | 'outputSchema' | 'nodes' | 'preflight' | 'returns' | 'partialOutcome'>;
    /**
     * Set when this workflow is the pass-through child a `forEach`/`repeat` over
     * one Tool or agent lowered to. Such a child is not a boundary of its own —
     * it stands in for the single call it wraps and forwards its whole validated
     * input to it — so the caller's `with` is checked against the child input
     * contract with runtime refinements stripped, exactly as a plain `tool:`
     * step checks its own `with`. The exact contract is still enforced at
     * runtime, by the child's own input validation and by the wrapped call.
     */
    readonly loopCalleeKind?: 'tool' | 'agent' | null;
};

const SUPPORTED_JSON_SCHEMA_KEYWORDS = new Set([
    '$comment',
    '$defs',
    '$id',
    '$ref',
    '$schema',
    'additionalProperties',
    'allOf',
    'anyOf',
    'const',
    'contains',
    'contentEncoding',
    'contentMediaType',
    'contentSchema',
    'default',
    'definitions',
    'dependentRequired',
    'dependentSchemas',
    'deprecated',
    'description',
    'else',
    'enum',
    'examples',
    'exclusiveMaximum',
    'exclusiveMinimum',
    'format',
    'if',
    'items',
    'maxContains',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minContains',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'multipleOf',
    'not',
    'oneOf',
    'pattern',
    'patternProperties',
    'prefixItems',
    'properties',
    'propertyNames',
    'readOnly',
    'required',
    'then',
    'title',
    'type',
    'unevaluatedItems',
    'unevaluatedProperties',
    'uniqueItems',
    'writeOnly',
]);

const SUPPORTED_JSON_SCHEMA_FORMATS = new Set([
    'byte',
    'date',
    'date-time',
    'double',
    'duration',
    'email',
    'float',
    'hostname',
    'int32',
    'int64',
    'ipv4',
    'ipv6',
    'iso-date-time',
    'iso-time',
    'json-pointer',
    'json-pointer-uri-fragment',
    'password',
    'regex',
    'relative-json-pointer',
    'time',
    'uri',
    'uri-reference',
    'uri-template',
    'url',
    'uuid',
]);

export type WorkflowContractCompatibilityInput = {
    readonly contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
    readonly contractPackages?: ReadonlyMap<string, string>;
    readonly packageDependencies?: ReadonlyMap<string, readonly string[]>;
    readonly workflows: readonly WorkflowDefinition[];
};

export type WorkflowContractCompatibilityDiagnostic = {
    readonly workflow: string;
    readonly step: string | null;
    readonly producer: string | null;
    readonly producerStep: string | null;
    readonly consumer: string;
    readonly fieldPath: string;
    readonly reason: string;
};

export class WorkflowContractCompatibilityError extends Error {
    public constructor(
        public readonly diagnostic: WorkflowContractCompatibilityDiagnostic,
    ) {
        const step = diagnostic.step === null ? '' : `, step "${diagnostic.step}"`;
        const producer = diagnostic.producer === null
            ? ''
            : `, producer "${diagnostic.producer}"`;
        super(
            `Workflow "${diagnostic.workflow}"${step}${producer}, consumer `
            + `"${diagnostic.consumer}", field "${diagnostic.fieldPath}": `
            + diagnostic.reason,
        );
        this.name = 'WorkflowContractCompatibilityError';
    }
}

export class WorkflowContractSchemaError extends Error {
    public constructor(
        public readonly contractId: string,
        public readonly fieldPath: string,
        detail: string,
    ) {
        super(`Contract "${contractId}", field "${fieldPath}": ${detail}`);
        this.name = 'WorkflowContractSchemaError';
    }
}

type ValidationContext = {
    readonly workflow: WorkflowDefinition;
    readonly workflows: ReadonlyMap<string, WorkflowDefinition>;
    readonly contracts: ContractTypeResolver;
    readonly inputType: StaticType;
    readonly nodesById: ReadonlyMap<string, CompiledWorkflowGraph['nodes'][number]>;
    readonly nodeIndexes: ReadonlyMap<string, number>;
    readonly conditionalControlTargets: ReadonlySet<string>;
    readonly outputTypes: Map<string, InferredValue>;
    readonly resolvingOutputs: Set<string>;
};

type ExpressionContext = {
    readonly validation: ValidationContext;
    readonly step: string | null;
    readonly fieldPath: string;
    readonly item: InferredValue | null;
    readonly indexAvailable: boolean;
    readonly locals: ReadonlyMap<string, InferredValue>;
    readonly presenceNarrowedPaths: ReadonlySet<string>;
    readonly nonNullNarrowedPaths: ReadonlySet<string>;
    readonly literalNarrowedPaths: ReadonlyMap<string, StaticLiteralValue>;
    readonly excludedLiteralPaths: ReadonlyMap<
        string,
        ReadonlyMap<string, StaticLiteralValue>
    >;
};

type StaticLiteralValue = null | boolean | number | string;

type GuardPaths = {
    readonly present: ReadonlySet<string>;
    readonly nonNull: ReadonlySet<string>;
    readonly literals: ReadonlyMap<string, StaticLiteralValue>;
    readonly excludedLiterals: ReadonlyMap<
        string,
        ReadonlyMap<string, StaticLiteralValue>
    >;
};

const UNKNOWN_TYPE = (reason: string): StaticType => ({kind: 'unknown', reason});
const NEVER_TYPE: StaticType = {kind: 'never'};
const NULL_TYPE: StaticType = {kind: 'null'};
const BOOLEAN_TYPE: StaticType = {kind: 'boolean'};
const INTEGER_TYPE: StaticType = {kind: 'integer'};
const NUMBER_TYPE: StaticType = {kind: 'number'};
const STRING_TYPE: StaticType = {kind: 'string'};
const NONNEGATIVE_SAFE_NUMBER_ASSERTIONS = {
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
} as const;
const NONNEGATIVE_SAFE_NUMBER_TYPE: StaticType = {
    kind: 'constrained',
    base: INTEGER_TYPE,
    assertions: NONNEGATIVE_SAFE_NUMBER_ASSERTIONS,
    assertionKey: stableJson(NONNEGATIVE_SAFE_NUMBER_ASSERTIONS),
};
const UUID_V4_ASSERTIONS = {
    pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
} as const;
const SHA256_DIGEST_ASSERTIONS = {
    pattern: '^sha256:[0-9a-f]{64}$',
} as const;
const WORKFLOW_LITERAL_NAME_ASSERTIONS = {
    minLength: 1,
    maxLength: 256,
    pattern: '^[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9_-]+)*$',
} as const;
const WORKFLOW_TOOL_ID_ASSERTIONS = {
    maxLength: 256,
    pattern: '^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$',
} as const;
const WORKFLOW_RECOVERY_LOOKUP_ASSERTIONS = {
    minLength: 1,
    maxLength: 512,
} as const;
const WORKFLOW_TOOL_FAILURE_CODE_ASSERTIONS = {
    minLength: 1,
    maxLength: 128,
} as const;
const WORKFLOW_TOOL_FAILURE_MESSAGE_ASSERTIONS = {
    minLength: 1,
    maxLength: 1_500,
} as const;
const SEMANTIC_IDENTIFIER_ASSERTIONS = {
    minLength: 1,
    maxLength: 256,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$',
} as const;
const RFC3339_ASSERTIONS = {
    format: 'date-time',
    pattern: '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|'
        + '[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|'
        + '(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))T'
        + '(?:(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?'
        + '(?:Z|([+-](?:[01]\\d|2[0-3]):[0-5]\\d)))$',
} as const;
const UUID_V4_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: UUID_V4_ASSERTIONS,
    assertionKey: stableJson(UUID_V4_ASSERTIONS),
};
const SHA256_DIGEST_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: SHA256_DIGEST_ASSERTIONS,
    assertionKey: stableJson(SHA256_DIGEST_ASSERTIONS),
};
const WORKFLOW_TOOL_ID_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: WORKFLOW_TOOL_ID_ASSERTIONS,
    assertionKey: stableJson(WORKFLOW_TOOL_ID_ASSERTIONS),
};
const WORKFLOW_RECOVERY_LOOKUP_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: WORKFLOW_RECOVERY_LOOKUP_ASSERTIONS,
    assertionKey: stableJson(WORKFLOW_RECOVERY_LOOKUP_ASSERTIONS),
};
const WORKFLOW_TOOL_FAILURE_CODE_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: WORKFLOW_TOOL_FAILURE_CODE_ASSERTIONS,
    assertionKey: stableJson(WORKFLOW_TOOL_FAILURE_CODE_ASSERTIONS),
};
const WORKFLOW_TOOL_FAILURE_MESSAGE_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: WORKFLOW_TOOL_FAILURE_MESSAGE_ASSERTIONS,
    assertionKey: stableJson(WORKFLOW_TOOL_FAILURE_MESSAGE_ASSERTIONS),
};
const SEMANTIC_IDENTIFIER_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: SEMANTIC_IDENTIFIER_ASSERTIONS,
    assertionKey: stableJson(SEMANTIC_IDENTIFIER_ASSERTIONS),
};
const RFC3339_STRING_TYPE: StaticType = {
    kind: 'constrained',
    base: STRING_TYPE,
    assertions: RFC3339_ASSERTIONS,
    assertionKey: stableJson(RFC3339_ASSERTIONS),
};

const NON_ASSERTION_SCHEMA_KEYS = new Set([
    '$comment',
    '$defs',
    '$id',
    '$ref',
    '$schema',
    'additionalProperties',
    'allOf',
    'anyOf',
    'const',
    'default',
    'definitions',
    'deprecated',
    'description',
    'enum',
    'examples',
    'items',
    'oneOf',
    'prefixItems',
    'properties',
    'readOnly',
    'required',
    'title',
    'type',
    'writeOnly',
]);

export function validateWorkflowCatalogContractCompatibility(
    input: WorkflowContractCompatibilityInput,
): void {
    const workflows = new Map(input.workflows.map((workflow) => [
        workflow.name,
        workflow,
    ]));
    const contracts = new ContractTypeResolver(
        input.contracts,
        input.contractPackages ?? new Map(),
        input.packageDependencies ?? new Map(),
    );
    contracts.validateAll();
    for (const workflow of input.workflows) {
        validateWorkflow({workflow, workflows, contracts});
    }
}

export function inferWorkflowScriptOutputTypes(input: Readonly<{
    workflowName: string;
    inputSchema: string;
    nodes: readonly CompiledWorkflowNode[];
    contracts: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
    childOutputContracts: ReadonlyMap<string, string>;
}>): ReadonlyMap<string, string> {
    const graphFor = (name: string, outputSchema: string, nodes: readonly CompiledWorkflowNode[] = []): WorkflowDefinition => ({
        name,
        graph: {name, inputSchema: input.inputSchema, outputSchema, nodes: [...nodes], preflight: {assert: []}, returns: {}, partialOutcome: null},
    });
    const workflow = graphFor(input.workflowName, input.inputSchema, input.nodes);
    const workflows = new Map([...input.childOutputContracts].map(([name, output]) => [name, graphFor(name, output)]));
    workflows.set(input.workflowName, workflow);
    const context = createValidationContext({workflow, workflows, contracts: new ContractTypeResolver(input.contracts, new Map(), new Map())});
    return new Map(input.nodes.map((node) => [node.id, staticTypeToScript(stepOutput(context, node.id).type)]));
}

function createValidationContext(input: {
    readonly workflow: WorkflowDefinition;
    readonly workflows: ReadonlyMap<string, WorkflowDefinition>;
    readonly contracts: ContractTypeResolver;
}): ValidationContext {
    const graph = input.workflow.graph;
    return {
        ...input,
        inputType: input.contracts.contract(graph.inputSchema),
        nodesById: new Map(graph.nodes.map((node) => [node.id, node])),
        nodeIndexes: new Map(graph.nodes.map((node) => [node.id, node.ordinal])),
        conditionalControlTargets: new Set(graph.nodes.flatMap((node) => {
            const definition = node.definition;
            if (!('branch' in definition)) return [];
            return [
                ...definition.branch.cases.map(({target}) => target),
                ...(definition.branch.default === undefined
                    ? []
                    : [definition.branch.default]),
            ].flatMap((target) => 'step' in target ? [target.step] : []);
        })),
        outputTypes: new Map(),
        resolvingOutputs: new Set(),
    };
}

function validateWorkflow(input: {
    readonly workflow: WorkflowDefinition;
    readonly workflows: ReadonlyMap<string, WorkflowDefinition>;
    readonly contracts: ContractTypeResolver;
}): void {
    const graph = input.workflow.graph;
    const context = createValidationContext(input);

    for (const [index, assertion] of graph.preflight.assert.entries()) {
        const message = workflowAssertionMessageExpression(assertion.message);
        if (message === null) continue;
        validateExpressionType(
            context,
            null,
            message,
            STRING_TYPE,
            `$.preflight.assert[${index}].message`,
            `${graph.name}.preflight.assert.message`,
        );
    }

    for (const node of graph.nodes) validateStep(context, node.definition);

    const expectedOutput = input.contracts.contract(graph.outputSchema);
    const returnsContext = expressionContext(context, null, '$.returns');
    validateNestedSelectAlternatives({
        context,
        step: null,
        value: graph.returns,
        expected: expectedOutput,
        valueContext: returnsContext,
        consumer: `${graph.name}.outputs`,
        unconstrained: (position) => `unconstrained workflow return ${position}`,
    });
    const returns = inferValue(graph.returns, returnsContext);
    assertCompatible({
        context,
        step: null,
        actual: returns,
        expected: expectedOutput,
        consumer: `${graph.name}.outputs`,
        fieldPath: '$.returns',
    });
    validatePartialOutcome(context);
}

function validatePartialOutcome(context: ValidationContext): void {
    const partial = context.workflow.graph.partialOutcome;
    if (partial === null) return;
    const outputType = context.contracts.contract(context.workflow.graph.outputSchema);
    const partialOutputType = narrowPartialOutcomeType(
        context,
        outputType,
        partial.discriminatorPath,
        partial.literal,
    );
    const discriminator = resolvePartialOutcomePath(
        context,
        partialOutputType,
        partial.discriminatorPath,
        '$.partialOutcome.discriminatorPath',
    );
    assertCompatible({
        context,
        step: null,
        actual: inferred(literalType(partial.literal)),
        expected: discriminator.type,
        consumer: `${context.workflow.name}.partialOutcome.discriminator`,
        fieldPath: '$.partialOutcome.literal',
    });
    validatePartialOutcomeIdArray(
        context,
        partialOutputType,
        partial.completedItemIdsPath,
        '$.partialOutcome.completedItemIdsPath',
    );
    validatePartialOutcomeIdArray(
        context,
        partialOutputType,
        partial.missingItemIdsPath,
        '$.partialOutcome.missingItemIdsPath',
    );
}

function narrowPartialOutcomeType(
    context: ValidationContext,
    outputType: StaticType,
    discriminatorPath: string,
    literal: string | number | boolean,
): StaticType {
    const segments = parseWorkflowPartialOutcomeJsonPath(discriminatorPath);
    const narrowed = segments.some(({wildcard}) => wildcard)
        ? null
        : narrowStaticTypeAtPath(
            outputType,
            segments.map(({property}) => property),
            literalType(literal),
        );
    if (narrowed !== null) return narrowed;
    fail({
        context,
        step: null,
        producer: `${context.workflow.name}.outputs`,
        consumer: `${context.workflow.name}.partialOutcome.discriminator`,
        fieldPath: '$.partialOutcome.literal',
        reason: `no output schema variant admits literal ${stableJson(literal)} at `
            + `path "${discriminatorPath}"`,
    });
}

function narrowStaticTypeAtPath(
    type: StaticType,
    properties: readonly string[],
    literal: StaticType,
): StaticType | null {
    if (type.kind === 'constrained') {
        const base = narrowStaticTypeAtPath(type.base, properties, literal);
        return base === null ? null : {...type, base};
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const variants = type.variants
            .map((variant) => narrowStaticTypeAtPath(variant, properties, literal))
            .filter((variant): variant is StaticType => variant !== null);
        if (variants.length === 0) return null;
        return type.kind === 'oneOf'
            ? oneOfType(variants)
            : unionType(variants);
    }
    if (properties.length === 0) {
        return typeMismatch(literal, type) === null ? type : null;
    }
    if (type.kind !== 'object') return null;
    const [propertyName, ...rest] = properties;
    const property = type.properties.get(propertyName);
    if (property === undefined || !property.required) return null;
    const narrowedProperty = narrowStaticTypeAtPath(property.type, rest, literal);
    if (narrowedProperty === null) return null;
    const narrowedProperties = new Map(type.properties);
    narrowedProperties.set(propertyName, {
        ...property,
        type: narrowedProperty,
    });
    return {
        ...type,
        properties: narrowedProperties,
    };
}

function excludeStaticLiteralAtPath(
    type: StaticType,
    properties: readonly string[],
    literal: StaticLiteralValue,
): StaticType | null {
    if (type.kind === 'constrained') {
        const base = excludeStaticLiteralAtPath(type.base, properties, literal);
        return base === null ? null : {...type, base};
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const variants = type.variants
            .map((variant) => excludeStaticLiteralAtPath(variant, properties, literal))
            .filter((variant): variant is StaticType => variant !== null);
        if (variants.length === 0) return null;
        return type.kind === 'oneOf'
            ? oneOfType(variants)
            : unionType(variants);
    }
    if (properties.length === 0) {
        const narrowed = withoutLiteral(type, literal);
        return narrowed.kind === 'never' ? null : narrowed;
    }
    if (type.kind !== 'object') return type;
    const [propertyName, ...rest] = properties;
    const property = type.properties.get(propertyName);
    if (property === undefined || !property.required) return type;
    const narrowedProperty = excludeStaticLiteralAtPath(property.type, rest, literal);
    if (narrowedProperty === null) return null;
    const narrowedProperties = new Map(type.properties);
    narrowedProperties.set(propertyName, {...property, type: narrowedProperty});
    return {...type, properties: narrowedProperties};
}

function validatePartialOutcomeIdArray(
    context: ValidationContext,
    outputType: StaticType,
    path: string,
    fieldPath: string,
): void {
    const resolved = resolvePartialOutcomePath(context, outputType, path, fieldPath);
    const items = arrayItems(resolved.type);
    if (items !== null && isIdentifierScalar(items)) return;
    fail({
        context,
        step: null,
        producer: `${context.workflow.name}.outputs`,
        consumer: `${context.workflow.name}.partialOutcome`,
        fieldPath,
        reason: `path "${path}" must resolve to an array of non-null scalar identifiers, `
            + `received ${describeType(resolved.type)}`,
    });
}

function resolvePartialOutcomePath(
    context: ValidationContext,
    outputType: StaticType,
    path: string,
    fieldPath: string,
): InferredValue {
    let current = inferred(outputType);
    let projected = false;
    for (const segment of parseWorkflowPartialOutcomeJsonPath(path)) {
        const property = staticProperty(current.type, segment.property);
        if (property === null) {
            fail({
                context,
                step: null,
                producer: `${context.workflow.name}.outputs`,
                consumer: `${context.workflow.name}.partialOutcome`,
                fieldPath,
                reason: `path "${path}" references unknown property "${segment.property}"`,
            });
        }
        if (!property.required) {
            fail({
                context,
                step: null,
                producer: `${context.workflow.name}.outputs`,
                consumer: `${context.workflow.name}.partialOutcome`,
                fieldPath,
                reason: `path "${path}" may be missing at property "${segment.property}"`,
            });
        }
        if (!segment.wildcard) {
            current = inferred(property.type);
            continue;
        }
        const items = arrayItems(property.type);
        if (items === null) {
            fail({
                context,
                step: null,
                producer: `${context.workflow.name}.outputs`,
                consumer: `${context.workflow.name}.partialOutcome`,
                fieldPath,
                reason: `path "${path}" applies [*] to non-array property `
                    + `"${segment.property}"`,
            });
        }
        current = inferred(items);
        projected = true;
    }
    return projected ? inferred(arrayType(current.type)) : current;
}

function validateStep(context: ValidationContext, step: WorkflowStep): void {
    const index = context.nodeIndexes.get(step.id);
    if (index === undefined) return;
    const stepPath = `$.steps[${index}]`;

    if ('when' in step && step.when !== undefined) {
        validateExpressionType(
            context,
            step.id,
            step.when,
            BOOLEAN_TYPE,
            `${stepPath}.when`,
            `${context.workflow.name}.steps.${step.id}.when`,
        );
    }
    for (const [assertionIndex, assertion] of (step.assert ?? []).entries()) {
        for (const [itemIndex, item] of assertion.items.entries()) {
            validateExpressionType(
                context,
                step.id,
                item,
                BOOLEAN_TYPE,
                `${stepPath}.assert[${assertionIndex}].items[${itemIndex}]`,
                `${context.workflow.name}.steps.${step.id}.assert`,
            );
        }
        const message = workflowAssertionMessageExpression(assertion.message);
        if (message !== null) {
            validateExpressionType(
                context,
                step.id,
                message,
                STRING_TYPE,
                `${stepPath}.assert[${assertionIndex}].message`,
                `${context.workflow.name}.steps.${step.id}.assert.message`,
            );
        }
    }

    if ('agent' in step || 'tool' in step) {
        const transferContext = stepTransferExpressionContext(
            context,
            step,
            stepPath,
        );
        const actual = inferTransfer(
            step,
            transferContext,
        );
        validateExplicitTransferValuesPresent(
            context,
            step.id,
            step,
            stepPath,
            transferContext,
        );
        if ('tool' in step) {
            const descriptor = context.nodesById.get(step.id)?.toolDescriptor;
            if (descriptor === undefined) {
                fail({
                    context,
                    step: step.id,
                    producer: null,
                    consumer: `${step.tool}.inputs`,
                    fieldPath: transferFieldPath(step, stepPath),
                    reason: 'Tool step has no exact compiled descriptor',
                });
            }
            const expectedInput = withoutRuntimeSchemaRefinements(
                context.contracts.contract(descriptor.input.contractId),
            );
            validateTransferSelects({
                context,
                step: step.id,
                transfer: step,
                expected: expectedInput,
                fieldPath: stepPath,
                transferContext,
                consumer: `${step.tool}.inputs`,
            });
            assertCompatible({
                context,
                step: step.id,
                actual,
                expected: expectedInput,
                consumer: `${step.tool}.inputs`,
                fieldPath: transferFieldPath(step, stepPath),
            });
        }
    }
    if ('agent' in step && step.memoryDelivery !== undefined) {
        validateExpressionType(context, step.id, step.memoryDelivery, memoryDeliveryType(),
            `${stepPath}.memoryDelivery`, `${context.workflow.name}.steps.${step.id}.memoryDelivery`);
    }
    if (
        'agent' in step
        && step.session !== undefined
        && 'strategy' in step.session
    ) {
        validateSessionBinding(
            context,
            step.id,
            step.session.bindTo,
            `${stepPath}.session.bindTo`,
        );
        if (step.session.strategy === 'fork') {
            const expectedSessionReference = (step.session.policy ?? 'prefer') === 'required'
                ? STRING_TYPE
                : unionType([STRING_TYPE, NULL_TYPE]);
            validateExpressionType(
                context,
                step.id,
                step.session.from,
                expectedSessionReference,
                `${stepPath}.session.from`,
                `${context.workflow.name}.steps.${step.id}.session.from`,
            );
        }
    }

    if ('workflow' in step) {
        validateTransfer(
            context,
            step.id,
            step,
            requireWorkflow(context, step.workflow),
            stepPath,
            null,
            step.when,
        );
    } else if ('forEach' in step) {
        const itemContext = expressionContext(
            context,
            step.id,
            `${stepPath}.forEach.items`,
        );
        const items = inferExpressionString(step.forEach.items, itemContext);
        const item = arrayItems(items.type);
        if (item === null || !items.present) {
            fail({
                context,
                step: step.id,
                producer: items.producer,
                consumer: `${step.forEach.workflow}.items`,
                fieldPath: `${stepPath}.forEach.items`,
                reason: item === null
                    ? `must be a statically known array, received ${describeType(items.type)}`
                    : 'may be missing',
            });
        }
        const loopItem: InferredValue = {
            type: item,
            present: true,
            producer: expressionProducer(step.forEach.items),
            propertyProducers: new Map(),
        };
        const key = inferExpressionString(step.forEach.key, {
            ...itemContext,
            fieldPath: `${stepPath}.forEach.key`,
            item: loopItem,
            indexAvailable: true,
        });
        assertCompatible({
            context,
            step: step.id,
            actual: key,
            expected: unionType([STRING_TYPE, NUMBER_TYPE, BOOLEAN_TYPE]),
            consumer: `${context.workflow.name}.steps.${step.id}.forEach.key`,
            fieldPath: `${stepPath}.forEach.key`,
        });
        validateTransfer(
            context,
            step.id,
            step.forEach,
            requireWorkflow(context, step.forEach.workflow),
            `${stepPath}.forEach`,
            loopItem,
        );
    } else if ('repeat' in step) {
        const child = requireWorkflow(context, step.repeat.workflow);
        const childOutput = context.contracts.contract(child.graph.outputSchema);
        assertCompatible({
            context,
            step: step.id,
            actual: inferValue(
                step.repeat.initial,
                expressionContext(context, step.id, `${stepPath}.repeat.initial`),
            ),
            expected: childOutput,
            consumer: `${context.workflow.name}.steps.${step.id}.repeat.initial`,
            fieldPath: `${stepPath}.repeat.initial`,
        });
        const iterationAssertions = {minimum: 1, maximum: step.repeat.maxIterations};
        const repeatContext = {
            ...expressionContext(context, step.id, `${stepPath}.repeat`),
            locals: new Map([
                ['accumulator', inferred(childOutput)],
                ['iteration', inferred({
                    kind: 'constrained',
                    base: INTEGER_TYPE,
                    assertions: iterationAssertions,
                    assertionKey: stableJson(iterationAssertions),
                })],
            ]),
        };
        assertCompatible({
            context,
            step: step.id,
            actual: inferExpressionString(step.repeat.until, repeatContext),
            expected: BOOLEAN_TYPE,
            consumer: `${context.workflow.name}.steps.${step.id}.repeat.until`,
            fieldPath: `${stepPath}.repeat.until`,
        });
        const expectedChildInput = childInputType(context, child);
        validateTransferSelects({
            context,
            step: step.id,
            transfer: step.repeat,
            expected: expectedChildInput,
            fieldPath: `${stepPath}.repeat`,
            transferContext: repeatContext,
            consumer: `${child.name}.inputs`,
        });
        const actual = inferTransfer(step.repeat, repeatContext);
        assertCompatible({
            context,
            step: step.id,
            actual,
            expected: expectedChildInput,
            consumer: `${child.name}.inputs`,
            fieldPath: transferFieldPath(step.repeat, `${stepPath}.repeat`),
        });
    } else if ('branch' in step) {
        const branchValue = inferExpressionString(step.branch.value, expressionContext(
            context,
            step.id,
            `${stepPath}.branch.value`,
        ));
        if (!branchValue.present || !isScalar(branchValue.type)) {
            fail({
                context,
                step: step.id,
                producer: branchValue.producer,
                consumer: `${context.workflow.name}.steps.${step.id}.branch`,
                fieldPath: `${stepPath}.branch.value`,
                reason: !branchValue.present
                    ? 'branch discriminator may be missing'
                    : `branch discriminator must be scalar, received ${describeType(branchValue.type)}`,
            });
        }
        if (step.branch.allowedValues !== undefined) {
            assertCompatible({
                context,
                step: step.id,
                actual: branchValue,
                expected: unionType(step.branch.allowedValues.map(literalType)),
                consumer: `${context.workflow.name}.steps.${step.id}.branch.allowedValues`,
                fieldPath: `${stepPath}.branch.value`,
            });
        } else {
            step.branch.cases.forEach((branchCase, caseIndex) => {
                assertCompatible({
                    context,
                    step: step.id,
                    actual: inferred(literalType(branchCase.value)),
                    expected: branchValue.type,
                    consumer: `${context.workflow.name}.steps.${step.id}.branch`,
                    fieldPath: `${stepPath}.branch.cases[${caseIndex}].value`,
                });
            });
        }
        step.branch.cases.forEach((branchCase, caseIndex) => {
            if (!('workflow' in branchCase.target)) return;
            validateTransfer(
                context,
                step.id,
                branchCase.target,
                requireWorkflow(context, branchCase.target.workflow),
                `${stepPath}.branch.cases[${caseIndex}].target`,
                null,
            );
        });
        if (step.branch.default !== undefined && 'workflow' in step.branch.default) {
            validateTransfer(
                context,
                step.id,
                step.branch.default,
                requireWorkflow(context, step.branch.default.workflow),
                `${stepPath}.branch.default`,
                null,
            );
        }
    } else if ('questionSet' in step) {
        if (step.questionSet.when !== undefined) {
            validateExpressionType(
                context,
                step.id,
                step.questionSet.when,
                BOOLEAN_TYPE,
                `${stepPath}.questionSet.when`,
                `${context.workflow.name}.steps.${step.id}.questionSet.when`,
            );
        }
        assertPresentValue(
            context,
            step.id,
            step.questionSet.idempotencyKey,
            `${stepPath}.questionSet.idempotencyKey`,
            `${context.workflow.name}.steps.${step.id}.questionSet.idempotencyKey`,
        );
        if (typeof step.questionSet.questions === 'string') {
            validateExpressionType(
                context,
                step.id,
                step.questionSet.questions,
                arrayType(UNKNOWN_TYPE('question payload')),
                `${stepPath}.questionSet.questions`,
                `${context.workflow.name}.steps.${step.id}.questionSet.questions`,
            );
        }
        if (typeof step.questionSet.responders === 'string') {
            validateExpressionType(
                context,
                step.id,
                step.questionSet.responders,
                arrayType(STRING_TYPE),
                `${stepPath}.questionSet.responders`,
                `${context.workflow.name}.steps.${step.id}.questionSet.responders`,
            );
        }
    }

    if ('select' in step) {
        const branches = inferWorkflowValueSelectRows(
            context,
            step.id,
            step.select,
            `${stepPath}.select`,
        );
        if (step.outputSchema !== undefined) {
            const expected = context.contracts.contract(step.outputSchema);
            branches.forEach((actual, index) => {
                assertCompatible({
                    context,
                    step: step.id,
                    actual,
                    expected,
                    consumer: `${context.workflow.name}.steps.${step.id}.output`,
                    fieldPath: `${stepPath}.select[${index}].value`,
                });
            });
        }
    } else if ('value' in step && step.outputSchema !== undefined) {
        const valueContext = assertionNarrowedExpressionContext(
            context,
            step,
            `${stepPath}.value`,
        );
        const expected = context.contracts.contract(step.outputSchema);
        const consumer = `${context.workflow.name}.steps.${step.id}.output`;
        validateNestedSelectAlternatives({
            context,
            step: step.id,
            value: step.value,
            expected,
            valueContext,
            consumer,
            unconstrained: (position) =>
                `unconstrained value step output ${position}`,
        });
        assertCompatible({
            context,
            step: step.id,
            actual: inferValue(step.value, valueContext),
            expected,
            consumer,
            fieldPath: `${stepPath}.value`,
        });
    }

    if ('code' in step) {
        const codeContext = stepTransferExpressionContext(context, step, stepPath);
        const inputs = inferTransfer(step, codeContext);
        validateExplicitTransferValuesPresent(context, step.id, step, stepPath, codeContext);
        const descriptor = createWorkflowScriptTypeEnvironmentDescriptor({
            namedTypes: [], variables: [{name: 'inputs', type: staticTypeToScript(inputs.type)}],
        });
        try {
            checkWorkflowScriptCode(step.code, descriptor, staticTypeToScript(context.contracts.contract(step.outputSchema)), 'inputs');
        } catch (error) {
            failExpression({...codeContext, fieldPath: `${stepPath}.code`}, error instanceof Error ? error.message : String(error));
        }
    }

    stepOutput(context, step.id);
}

function assertionNarrowedExpressionContext(
    context: ValidationContext,
    step: WorkflowStep,
    fieldPath: string,
): ExpressionContext {
    const narrowed = stepTransferExpressionContext(context, step, fieldPath);
    const guards = (step.assert ?? []).flatMap((assertion) =>
        assertion.items.map((item) =>
            collectConsequentGuardPaths(parseWorkflowExpression(item))
        )
    );
    return guards.reduce(withGuardNarrowings, narrowed);
}

function stepTransferExpressionContext(
    context: ValidationContext,
    step: WorkflowStep,
    fieldPath: string,
): ExpressionContext {
    const base = expressionContext(context, step.id, fieldPath);
    return step.when === undefined
        ? base
        : withGuardNarrowings(
            base,
            collectConsequentGuardPaths(parseWorkflowExpression(step.when)),
        );
}

function validateExplicitTransferValuesPresent(
    context: ValidationContext,
    step: string,
    transfer: {
        readonly with?: WorkflowWith;
    },
    fieldPath: string,
    expression: ExpressionContext,
): void {
    const values = transfer.with;
    if (typeof values === 'object' && !isWorkflowValueSelect(values)) {
        for (const [name, value] of Object.entries(values)) {
            assertPresentValue(
                context,
                step,
                value,
                propertyPath(`${fieldPath}.with`, name),
                `${context.workflow.name}.steps.${step}.with.${name}`,
                expression,
            );
        }
    }
}

let resolvedMemoryDeliveryType: StaticType | undefined;

function memoryDeliveryType(): StaticType {
    if (resolvedMemoryDeliveryType !== undefined) return resolvedMemoryDeliveryType;
    const contractId = 'sprout://contracts/workflow-memory-delivery-artifacts';
    const resolver = new ContractTypeResolver(new Map([[contractId, z.toJSONSchema(MemoryDeliveryArtifactsSchema)]]), new Map(), new Map());
    resolvedMemoryDeliveryType = withoutRuntimeSchemaRefinements(resolver.contract(contractId));
    return resolvedMemoryDeliveryType;
}

function validateExpressionType(
    context: ValidationContext,
    step: string | null,
    expression: string,
    expected: StaticType,
    fieldPath: string,
    consumer: string,
): void {
    assertCompatible({
        context,
        step,
        actual: inferExpressionString(
            expression,
            expressionContext(context, step, fieldPath),
        ),
        expected,
        consumer,
        fieldPath,
    });
}

function validateSessionBinding(
    context: ValidationContext,
    step: string,
    value: WorkflowValue,
    fieldPath: string,
): void {
    const actual = inferValue(value, expressionContext(context, step, fieldPath));
    if (!actual.present) {
        fail({
            context,
            step,
            producer: actual.producer,
            consumer: `${context.workflow.name}.steps.${step}.session.bindTo`,
            fieldPath,
            reason: 'value may be missing',
        });
    }
    if (!typeMayBeNull(actual.type)) return;
    fail({
        context,
        step,
        producer: actual.producer,
        consumer: `${context.workflow.name}.steps.${step}.session.bindTo`,
        fieldPath,
        reason: 'value may be null',
    });
}

function typeMayBeNull(type: StaticType): boolean {
    if (type.kind === 'null') return true;
    if (type.kind === 'literal') return type.value === null;
    if (type.kind === 'constrained') return typeMayBeNull(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.some(typeMayBeNull);
    }
    return false;
}

function assertPresentValue(
    context: ValidationContext,
    step: string,
    value: WorkflowValue,
    fieldPath: string,
    consumer: string,
    expression?: ExpressionContext,
): void {
    const actual = inferValue(value, expression === undefined
        ? expressionContext(context, step, fieldPath)
        : {...expression, fieldPath});
    if (actual.present) return;
    fail({
        context,
        step,
        producer: actual.producer,
        consumer,
        fieldPath,
        reason: 'value may be missing',
    });
}

function validateTransfer(
    context: ValidationContext,
    stepId: string,
    transfer: {
        readonly with?: WorkflowWith;
    },
    child: WorkflowDefinition,
    fieldPath: string,
    item: InferredValue | null,
    when?: string,
): void {
    const expected = childInputType(context, child);
    const base = expressionContext(context, stepId, fieldPath);
    const transferContext: ExpressionContext = {
        ...(when === undefined
            ? base
            : withGuardNarrowings(
                base,
                collectConsequentGuardPaths(parseWorkflowExpression(when)),
            )),
        item,
        indexAvailable: item !== null,
    };
    validateTransferSelects({
        context,
        step: stepId,
        transfer,
        expected,
        fieldPath,
        transferContext,
        consumer: `${child.name}.inputs`,
    });
    const actual = inferTransfer(transfer, transferContext);
    assertCompatible({
        context,
        step: stepId,
        actual,
        expected,
        consumer: `${child.name}.inputs`,
        fieldPath: transferFieldPath(transfer, fieldPath),
    });
}

/**
 * The type a caller's `with` is checked against for one child workflow.
 *
 * A child a single-callee `forEach`/`repeat` lowered to is a pass-through: it
 * declares the callee's own input contract and forwards its whole validated
 * input to the one step it wraps. Checking the caller against the unstripped
 * contract would reject `with: {repository: ${item.repository}}` on the loop
 * while the very same transfer passes on a plain `tool:` step, so the loop site
 * is checked exactly like that plain step — structure enforced statically,
 * `minLength`/`pattern`/`minimum` left to the runtime validation the child and
 * the wrapped call still perform.
 */
function childInputType(
    context: ValidationContext,
    child: WorkflowDefinition,
): StaticType {
    const declared = context.contracts.contract(child.graph.inputSchema);
    return child.loopCalleeKind === undefined || child.loopCalleeKind === null
        ? declared
        : withoutRuntimeSchemaRefinements(declared);
}

/** Checks each `with` select alternative against the consumer input contract. */
function validateTransferSelects(input: {
    readonly context: ValidationContext;
    readonly step: string;
    readonly transfer: {readonly with?: WorkflowWith};
    readonly expected: StaticType;
    readonly fieldPath: string;
    readonly transferContext: ExpressionContext;
    readonly consumer: string;
}): void {
    const values = input.transfer.with;
    if (values === undefined || typeof values === 'string') return;
    validateNestedSelectAlternatives({
        context: input.context,
        step: input.step,
        value: values,
        expected: input.expected,
        valueContext: {
            ...input.transferContext,
            fieldPath: `${input.fieldPath}.with`,
        },
        consumer: input.consumer,
        unconstrained: (position) => `unconstrained step input ${position}`,
    });
}

function inferTransfer(
    transfer: {
        readonly with?: WorkflowWith;
    },
    context: ExpressionContext,
): InferredValue {
    if (typeof transfer.with === 'string') {
        const inferred = inferExpressionString(transfer.with, {
            ...context,
            fieldPath: `${context.fieldPath}.with`,
        });
        if (requireObject(inferred.type) === null || !inferred.present) {
            fail({
                context: context.validation,
                step: context.step,
                producer: inferred.producer,
                consumer: 'step input',
                fieldPath: `${context.fieldPath}.with`,
                reason: !inferred.present
                    ? 'with expression may be missing'
                    : `with expression must be a statically known object, received ${
                        describeType(inferred.type)
                    }`,
            });
        }
        return inferred;
    }

    if (transfer.with !== undefined) {
        return inferValue(transfer.with, {
            ...context,
            fieldPath: `${context.fieldPath}.with`,
        });
    }
    return inferred(objectType({}, null));
}

function inferObjectMap(
    values: Readonly<Record<string, WorkflowValue>>,
    context: ExpressionContext,
): InferredValue {
    return inferObjectValue(values, context, inferValue);
}

function inferObjectValue<T>(
    values: Readonly<Record<string, T>>,
    context: ExpressionContext,
    inferNested: (value: T, context: ExpressionContext) => InferredValue,
): InferredValue {
    const properties: Record<string, StaticProperty> = {};
    const producers = new Map<string, string>();
    for (const [name, value] of Object.entries(values)) {
        const nested = inferNested(value, {
            ...context,
            fieldPath: propertyPath(context.fieldPath, name),
        });
        properties[name] = {
            type: nested.type,
            required: nested.present,
            defaulted: false,
        };
        if (nested.producer !== null) producers.set(name, nested.producer);
    }
    const distinctProducers = new Set(producers.values());
    return {
        type: objectType(properties, null),
        present: true,
        producer: distinctProducers.size === 1
            ? distinctProducers.values().next().value ?? null
            : null,
        propertyProducers: producers,
    };
}

function inferArrayValue<T>(
    values: readonly T[],
    context: ExpressionContext,
    inferNested: (value: T, context: ExpressionContext) => InferredValue,
): InferredValue {
    const items = values.map((entry, index) => inferNested(entry, {
        ...context,
        fieldPath: `${context.fieldPath}[${index}]`,
    }));
    const missing = items.find((item) => !item.present);
    if (missing !== undefined) {
        fail({
            context: context.validation,
            step: context.step,
            producer: missing.producer,
            consumer: 'array item',
            fieldPath: context.fieldPath,
            reason: 'array item may be missing',
        });
    }
    return inferred(constrainArrayMaximum(arrayType(
        unionType(items.map((item) => item.type)),
        items.length,
    ), items.length));
}

function inferWorkflowValueSelectRows(
    context: ValidationContext,
    step: string | null,
    rows: readonly WorkflowValueSelectRow[],
    fieldPath: string,
    baseContext?: ExpressionContext,
): readonly InferredValue[] {
    let precedingContext = baseContext === undefined
        ? expressionContext(context, step, fieldPath)
        : {...baseContext, fieldPath};
    return rows.map((row, index) => {
        const rowPath = `${fieldPath}[${index}]`;
        const output = inferValue(
            row.value,
            workflowValueSelectRowContext(
                context,
                step,
                row,
                rowPath,
                precedingContext,
            ),
        );
        if (row.when !== undefined) {
            precedingContext = withGuardNarrowings(
                precedingContext,
                collectAlternateGuardPaths(parseWorkflowExpression(row.when)),
            );
        }
        return output;
    });
}

function workflowValueSelectRowContext(
    context: ValidationContext,
    step: string | null,
    row: {readonly when?: string},
    rowPath: string,
    precedingContext?: ExpressionContext,
): ExpressionContext {
    const baseContext = precedingContext
        ?? expressionContext(context, step, rowPath);
    let valueContext = {...baseContext, fieldPath: `${rowPath}.value`};
    if (row.when === undefined) return valueContext;
    const conditionPath = `${rowPath}.when`;
    assertCompatible({
        context,
        step,
        actual: inferExpressionString(
            row.when,
            {...baseContext, fieldPath: conditionPath},
        ),
        expected: BOOLEAN_TYPE,
        consumer: step === null
            ? `${context.workflow.name}.returns.select.when`
            : `${context.workflow.name}.steps.${step}.select.when`,
        fieldPath: conditionPath,
    });
    const guardedPaths = collectConsequentGuardPaths(
        parseWorkflowExpression(row.when),
    );
    valueContext = withGuardNarrowings(valueContext, guardedPaths);
    return valueContext;
}

function mergeWorkflowValueSelectBranches(
    branches: readonly InferredValue[],
): InferredValue {
    if (branches.length === 0) {
        return inferred(UNKNOWN_TYPE('value select has no rows'));
    }
    const missing = branches.find((branch) => !branch.present);
    return {
        type: unionType(branches.map((branch) => branch.type)),
        present: missing === undefined,
        producer: missing?.producer ?? null,
        propertyProducers: new Map(),
    };
}

/**
 * Every select alternative is checked against the boundary of the position it
 * sits in, not against the union of its rows. The walk therefore descends the
 * value tree carrying the expected type, and at each table asserts one row value
 * at a time, with a JSON pointer down to that row.
 */
function validateNestedSelectAlternatives(input: {
    readonly context: ValidationContext;
    readonly step: string | null;
    readonly value: WorkflowSelectableValue;
    readonly expected: StaticType;
    readonly valueContext: ExpressionContext;
    readonly consumer: string;
    readonly unconstrained: (position: string) => string;
}): void {
    const {context, step, value, expected, valueContext, consumer} = input;
    if (isWorkflowValueSelect(value)) {
        let precedingContext = valueContext;
        value.select.forEach((row, index) => {
            const rowPath = `${valueContext.fieldPath}.select[${index}]`;
            const rowContext = workflowValueSelectRowContext(
                context,
                step,
                row,
                rowPath,
                precedingContext,
            );
            assertCompatible({
                context,
                step,
                actual: inferValue(row.value, rowContext),
                expected,
                consumer,
                fieldPath: `${rowPath}.value`,
            });
            validateNestedSelectAlternatives({
                ...input,
                value: row.value,
                valueContext: rowContext,
            });
            if (row.when !== undefined) {
                precedingContext = withGuardNarrowings(
                    precedingContext,
                    collectAlternateGuardPaths(parseWorkflowExpression(row.when)),
                );
            }
        });
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((entry, index) => {
            validateNestedSelectAlternatives({
                ...input,
                value: entry,
                expected: staticProperty(expected, index)?.type
                    ?? UNKNOWN_TYPE(input.unconstrained('array item')),
                valueContext: {
                    ...valueContext,
                    fieldPath: `${valueContext.fieldPath}[${index}]`,
                },
            });
        });
        return;
    }
    if (!isRecord(value)) return;
    for (const [name, entry] of Object.entries(value)) {
        validateNestedSelectAlternatives({
            ...input,
            value: entry,
            expected: staticProperty(expected, name)?.type
                ?? UNKNOWN_TYPE(input.unconstrained(`property ${JSON.stringify(name)}`)),
            valueContext: {
                ...valueContext,
                fieldPath: propertyPath(valueContext.fieldPath, name),
            },
        });
    }
}

function inferValue(
    value: WorkflowSelectableValue,
    context: ExpressionContext,
): InferredValue {
    if (isWorkflowValueSelect(value)) {
        return mergeWorkflowValueSelectBranches(inferWorkflowValueSelectRows(
            context.validation,
            context.step,
            value.select,
            `${context.fieldPath}.select`,
            context,
        ));
    }
    if (typeof value === 'string') return inferString(value, context);
    if (value === null) return inferred(NULL_TYPE);
    if (typeof value === 'boolean' || typeof value === 'number') {
        return inferred(literalType(value));
    }
    if (Array.isArray(value)) {
        return inferArrayValue(value, context, inferValue);
    }
    return inferObjectMap(value, context);
}

function inferString(source: string, context: ExpressionContext): InferredValue {
    const trimmed = source.trim();
    if (/^\$\{[\s\S]+\}$/u.test(trimmed)) {
        return inferExpressionString(trimmed, context);
    }
    const expressions = extractWorkflowExpressions(source);
    for (const expression of expressions) {
        const nested = inferExpressionString(expression, context);
        if (!nested.present || !isScalar(nested.type)) {
            fail({
                context: context.validation,
                step: context.step,
                producer: nested.producer,
                consumer: 'string interpolation',
                fieldPath: context.fieldPath,
                reason: !nested.present
                    ? 'interpolated value may be missing'
                    : `interpolated value must be scalar, received ${describeType(nested.type)}`,
            });
        }
    }
    return expressions.length === 0
        ? inferred({kind: 'literal', value: source})
        : inferred(STRING_TYPE);
}

function inferExpressionString(
    expression: string,
    context: ExpressionContext,
): InferredValue {
    const node = parseWorkflowExpression(expression);
    const checked = inferWithTypeScript(node, context);
    const value = inferExpressionNode(node, context);
    return {
        ...value,
        present: value.present && checked.present,
        producer: expressionProducer(expression),
    };
}

function inferExpressionNode(
    rawNode: ts.Expression,
    context: ExpressionContext,
): InferredValue {
    const node = unwrapExpression(rawNode);
    const literal = staticExpressionLiteral(node);
    if (literal !== undefined) return inferred(literalType(literal));
    if (ts.isIdentifier(node)) {
        if (node.text === 'undefined') return {...inferred(NEVER_TYPE), present: false};
        return inferPath(node.text, [], context);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const receiver = node.expression;
        const key = ts.isPropertyAccessExpression(node) ? node.name.text : expressionLiteralPathKey(node.argumentExpression);
        if (key === 'length') {
            const value = inferExpressionNode(receiver, context);
            if (isString(value.type) || requireArrayType(value.type) !== null) return inferred(NONNEGATIVE_SAFE_NUMBER_TYPE);
        }
        if (node.questionDotToken === undefined) {
            const path = expressionStaticPath(node);
            if (path !== null) return inferPath(path.root, path.segments, context);
        }
        const value = inferExpressionNode(receiver, context);
        const safeValue = node.questionDotToken === undefined ? value : {...value, type: withoutNull(value.type), present: true};
        const accessed = key === null && ts.isElementAccessExpression(node)
            ? inferDynamicIndex(safeValue, inferExpressionNode(node.argumentExpression, context), node, context)
            : resolvePathSegments(safeValue, [key ?? ''], context);
        return node.questionDotToken === undefined ? accessed : {...accessed, present: false};
    }
    if (ts.isArrayLiteralExpression(node)) {
        const values: StaticType[] = [];
        let minimum = 0;
        let maximum: number | null = 0;
        for (const element of node.elements) {
            const spread = ts.isSpreadElement(element);
            const value = inferExpressionNode(spread ? element.expression : element, context);
            assertExpressionPresent(value, context, 'array item');
            if (spread) {
                const array = requireArrayType(value.type);
                if (array === null) return inferWithTypeScript(node, context);
                values.push(array.items);
                minimum += array.minItems;
                const itemMaximum = arrayMaximum(value.type);
                maximum = maximum === null || itemMaximum === null ? null : maximum + itemMaximum;
            } else {
                values.push(value.type);
                minimum++;
                if (maximum !== null) maximum++;
            }
        }
        const type = arrayType(unionType(values), minimum);
        return inferred(maximum === null ? type : constrainArrayMaximum(type, maximum));
    }
    if (ts.isObjectLiteralExpression(node)) {
        let type = objectType({}, null);
        for (const property of node.properties) {
            if (ts.isSpreadAssignment(property)) {
                const value = inferExpressionNode(property.expression, context);
                const object = requireObject(value.type);
                if (object === null) return inferWithTypeScript(node, context);
                type = mergeShallowStaticObjects(type, object);
                continue;
            }
            if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return inferWithTypeScript(node, context);
            const name = ts.isComputedPropertyName(property.name)
                ? expressionLiteralPathKey(property.name.expression)
                : property.name.text;
            if (name === null) return inferWithTypeScript(node, context);
            const value = inferExpressionNode(ts.isShorthandPropertyAssignment(property) ? property.name : property.initializer, context);
            type = mergeShallowStaticObjects(type, objectType({[name]: {type: value.type, required: value.present, defaulted: false}}, null));
        }
        return inferred(type);
    }
    if (ts.isConditionalExpression(node)) {
        inferExpressionNode(node.condition, context);
        const rawConsequent = inferExpressionNode(node.whenTrue, withGuardNarrowings(context, collectConsequentGuardPaths(node.condition)));
        const consequent = {...rawConsequent, present: rawConsequent.present || membershipGuardMatchesIndex(node.condition, node.whenTrue)};
        const alternate = inferExpressionNode(node.whenFalse, withGuardNarrowings(context, collectAlternateGuardPaths(node.condition)));
        return {type: unionType([consequent.type, alternate.type]), present: consequent.present && alternate.present,
            producer: consequent.producer ?? alternate.producer, propertyProducers: new Map()};
    }
    if (ts.isPrefixUnaryExpression(node)) {
        const operand = inferExpressionNode(node.operand, context);
        if (node.operator === ts.SyntaxKind.ExclamationToken) return inferred(BOOLEAN_TYPE);
        assertExpressionPresent(operand, context, 'numeric expression');
        if (!isNumber(operand.type)) failExpression(context, 'numeric operator requires a number', operand.producer, node);
        return inferred(NUMBER_TYPE);
    }
    if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind;
        const left = inferExpressionNode(node.left, context);
        if (operator === ts.SyntaxKind.QuestionQuestionToken) {
            const right = inferExpressionNode(node.right, context);
            return {type: unionType([withoutNull(left.type), right.type]), present: right.present,
                producer: left.producer ?? right.producer, propertyProducers: new Map()};
        }
        const guards = operator === ts.SyntaxKind.AmpersandAmpersandToken ? collectConsequentGuardPaths(node.left)
            : operator === ts.SyntaxKind.BarBarToken ? collectAlternateGuardPaths(node.left) : null;
        const right = inferExpressionNode(node.right, guards === null ? context : withGuardNarrowings(context, guards));
        if ([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.InKeyword].includes(operator)) return inferred(BOOLEAN_TYPE);
        if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(operator)) {
            return inferred(isBoolean(left.type) && isBoolean(right.type) ? BOOLEAN_TYPE : unionType([left.type, right.type]));
        }
        if ([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken,
            ts.SyntaxKind.GreaterThanEqualsToken].includes(operator)) {
            if (!orderedComparable(left.type, right.type)) failExpression(context, 'ordered comparison requires two numbers or two strings', null, node);
            return inferred(BOOLEAN_TYPE);
        }
        assertExpressionPresent(left, context, 'arithmetic expression');
        assertExpressionPresent(right, context, 'arithmetic expression');
        if (operator === ts.SyntaxKind.PlusToken && isString(left.type) && isString(right.type)) {
            const leftLiterals = staticStringLiterals(left.type);
            const rightLiterals = staticStringLiterals(right.type);
            if (leftLiterals !== null && rightLiterals !== null && leftLiterals.length * rightLiterals.length <= 1000) {
                return inferred(unionType(leftLiterals.flatMap((a) => rightLiterals.map((b) => literalType(a + b)))));
            }
            const minimum = stringMinimumLength(left.type) + stringMinimumLength(right.type);
            const leftMaximum = stringMaximumLength(left.type);
            const rightMaximum = stringMaximumLength(right.type);
            const maximum = leftMaximum === null || rightMaximum === null ? null : leftMaximum + rightMaximum;
            const pattern = concatenatedStringPattern(left.type, right.type);
            const assertions = {...(minimum > 0 ? {minLength: minimum} : {}), ...(maximum === null ? {} : {maxLength: maximum}),
                ...(pattern === null ? {} : {pattern})};
            return inferred(Object.keys(assertions).length === 0 ? STRING_TYPE : {kind: 'constrained', base: STRING_TYPE,
                assertions, assertionKey: stableJson(assertions)});
        }
        if (!isNumber(left.type) || !isNumber(right.type)) return inferWithTypeScript(node, context);
        return inferred(NUMBER_TYPE);
    }
    if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
            const name = node.expression.text;
            if (['distinctBy', 'indexBy', 'associateBy', 'sortBy', 'sumBy'].includes(name)) {
                return inferWorkflowSelectorExpression(name, node, context);
            }
            return inferNamedCallExpression(name, node.arguments, node, context);
        }
        if (ts.isPropertyAccessExpression(node.expression)) {
            const name = node.expression.name.text;
            const receiver = node.expression.expression;
            if (['map', 'filter', 'some', 'every', 'find', 'flatMap'].includes(name)) {
                return inferArrayCallbackExpression(name, receiver, node, context);
            }
            return inferNamedCallExpression(name, [receiver, ...node.arguments], node, context);
        }
    }
    return inferWithTypeScript(node, context);
}

const inferredScriptTypes = new Map<string, InferredValue>();
const MAX_INFERRED_SCRIPT_TYPES = 2048;

function inferWithTypeScript(node: ts.Expression, context: ExpressionContext): InferredValue {
    const roots = new Map<string, StaticType>([
        ['inputs', narrowTypeForScriptScope(context.validation.inputType, 'inputs', context)],
        ['run', objectType({id: requiredProperty(STRING_TYPE), workflowName: requiredProperty(STRING_TYPE), startedAt: requiredProperty(STRING_TYPE)}, null)],
        ['context', UNKNOWN_TYPE('context has no static contract')],
        ['session', UNKNOWN_TYPE('session has no static contract')],
    ]);
    if (context.item !== null) roots.set('item', context.item.type);
    if (context.indexAvailable) roots.set('index', INTEGER_TYPE);
    for (const [name, value] of context.locals) roots.set(name, value.type);
    const steps: Record<string, StaticProperty> = {};
    const collectSteps = (part: ts.Node): void => {
        if (ts.isExpression(part)) {
            const path = expressionStaticPath(part);
            const stepId = path?.root === 'steps' ? path.segments[0] : undefined;
            if (typeof stepId === 'string' && !(stepId in steps)) {
                const output = inferPath('steps', [stepId, 'output'], context);
                const state: Record<string, StaticProperty> = {
                    output: {type: narrowTypeForScriptScope(output.type, `steps.${stepId}.output`, context), required: output.present, defaulted: false},
                    execution: requiredProperty(stepToolExecution(context.validation, stepId).type),
                    outcome: requiredProperty(stepOutcome(context.validation, stepId).type),
                    sessionRef: requiredProperty(stepSessionReference(context.validation, stepId).type),
                    runtime: requiredProperty(stepRuntime(stepId).type),
                };
                if (context.validation.nodesById.get(stepId)?.toolDescriptor?.effect === 'mutation') {
                    state.report = requiredProperty(stepMutationReport(context.validation, stepId).type);
                }
                steps[stepId] = requiredProperty(narrowTypeForScriptScope(
                    objectType(state, null),
                    `steps.${stepId}`,
                    context,
                ));
            }
        }
        ts.forEachChild(part, collectSteps);
    };
    collectSteps(node);
    roots.set('steps', objectType(steps, null));
    const declarations = [WORKFLOW_SCRIPT_HELPER_DECLARATIONS, ...[...roots].map(([name, type]) =>
        `declare const ${name}: ${staticTypeToScript(type)};`)];
    const source = node.getText();
    const declarationSource = declarations.join('\n');
    const cacheKey = stableSha256({source, declarations: declarationSource});
    const cached = inferredScriptTypes.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
        const inspection = inspectWorkflowScriptType(source, declarationSource);
        const type = scriptTypeToStatic(inspection.type, inspection.checker, inspection.expression);
        const result = {...inferred(type), present: !scriptTypeMayBeUndefined(inspection.type)};
        if (inferredScriptTypes.size >= MAX_INFERRED_SCRIPT_TYPES) {
            const oldest = inferredScriptTypes.keys().next().value;
            if (oldest !== undefined) inferredScriptTypes.delete(oldest);
        }
        inferredScriptTypes.set(cacheKey, result);
        return result;
    } catch (error) {
        return failExpression(context, error instanceof Error ? error.message : String(error), null, node);
    }
}

function narrowTypeForScriptScope(type: StaticType, prefix: string, context: ExpressionContext): StaticType {
    let narrowed = narrowValueByLiteralGuards(inferred(type), prefix, context).type;
    for (const path of context.presenceNarrowedPaths) {
        if (path === prefix) {
            if (context.nonNullNarrowedPaths.has(path)) narrowed = withoutNull(narrowed);
        } else if (path.startsWith(`${prefix}.`)) {
            narrowed = narrowStaticTypeByPresencePath(narrowed, path.slice(prefix.length + 1).split('.'), context.nonNullNarrowedPaths.has(path));
        }
    }
    return narrowed;
}

function staticTypeToScript(type: StaticType): string {
    switch (type.kind) {
        case 'unknown': return 'unknown';
        case 'never': return 'never';
        case 'null': return 'null';
        case 'literal': return JSON.stringify(type.value);
        case 'boolean': return 'boolean';
        case 'integer':
        case 'number': return 'number';
        case 'string': return 'string';
        case 'constrained': return staticTypeToScript(type.base);
        case 'union':
        case 'oneOf': return `(${type.variants.map(staticTypeToScript).join(' | ')})`;
        case 'array': {
            const element = staticTypeToScript(type.items);
            return type.minItems === 0 ? `Array<${element}>` : `[${Array.from({length: Math.min(type.minItems, 32)}, () => element).join(', ')}, ...Array<${element}>]`;
        }
        case 'object': {
            const members = [...type.properties].map(([key, property]) =>
                `${JSON.stringify(key)}${property.required ? '' : '?'}: ${staticTypeToScript(property.type)}`);
            if (type.additional !== null) members.push(`[key: string]: ${staticTypeToScript(type.additional)}`);
            return `{${members.join('; ')}}`;
        }
    }
}

function scriptTypeMayBeUndefined(type: ts.Type): boolean {
    return (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0
        || (type.isUnion() && type.types.some(scriptTypeMayBeUndefined));
}

function scriptTypeToStatic(type: ts.Type, checker: ts.TypeChecker, node: ts.Node, depth = 0): StaticType {
    if (depth > 64) return UNKNOWN_TYPE('recursive JavaScript result');
    if (type.isUnion()) return unionType(type.types.map((member) => scriptTypeToStatic(member, checker, node, depth + 1)));
    if ((type.flags & (ts.TypeFlags.Never | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0) return NEVER_TYPE;
    if ((type.flags & ts.TypeFlags.Null) !== 0) return NULL_TYPE;
    if (type.isStringLiteral() || type.isNumberLiteral()) return literalType(type.value);
    if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) return literalType(checker.typeToString(type) === 'true');
    if ((type.flags & ts.TypeFlags.StringLike) !== 0) return STRING_TYPE;
    if ((type.flags & ts.TypeFlags.NumberLike) !== 0) return NUMBER_TYPE;
    if ((type.flags & ts.TypeFlags.BooleanLike) !== 0) return BOOLEAN_TYPE;
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
        const arguments_ = checker.getTypeArguments(type as ts.TypeReference);
        const items = unionType(arguments_.map((member) => scriptTypeToStatic(member, checker, node, depth + 1)));
        if (items.kind === 'never') return constrainArrayMaximum(arrayType(items), 0);
        if (!checker.isTupleType(type)) return arrayType(items);
        const flags = (type as ts.TupleTypeReference).target.elementFlags;
        const array = arrayType(items, flags.filter((flag) => (flag & ts.ElementFlags.Required) !== 0).length);
        return flags.some((flag) => (flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) !== 0)
            ? array
            : constrainArrayMaximum(array, arguments_.length);
    }
    if ((type.flags & ts.TypeFlags.Object) === 0 && !type.isIntersection()) return UNKNOWN_TYPE(`JavaScript result ${checker.typeToString(type)}`);
    if (type.getCallSignatures().length > 0) return UNKNOWN_TYPE('function result is not JSON');
    const properties: Record<string, StaticProperty> = {};
    for (const property of checker.getPropertiesOfType(type)) {
        const member = checker.getTypeOfSymbolAtLocation(property, node);
        properties[property.name] = {
            type: scriptTypeToStatic(member, checker, node, depth + 1),
            required: (property.flags & ts.SymbolFlags.Optional) === 0 && !scriptTypeMayBeUndefined(member),
            defaulted: false,
        };
    }
    const indexType = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    return objectType(properties, indexType === undefined ? null : scriptTypeToStatic(indexType, checker, node, depth + 1));
}

function membershipGuardMatchesIndex(rawCondition: ts.Expression, rawValue: ts.Expression): boolean {
    const condition = unwrapExpression(rawCondition);
    const value = unwrapExpression(rawValue);
    if (!ts.isBinaryExpression(condition)) return false;
    if (condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        return membershipGuardMatchesIndex(condition.left, value) || membershipGuardMatchesIndex(condition.right, value);
    }
    return condition.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isElementAccessExpression(value)
        && condition.left.getText() === value.argumentExpression.getText()
        && condition.right.getText() === value.expression.getText();
}

function unwrapExpression(node: ts.Expression): ts.Expression {
    return ts.isParenthesizedExpression(node) ? unwrapExpression(node.expression) : node;
}

function staticStringLiterals(type: StaticType): readonly string[] | null {
    if (type.kind === 'literal') {
        return typeof type.value === 'string' ? [type.value] : null;
    }
    if (type.kind === 'constrained') return staticStringLiterals(type.base);
    if (type.kind !== 'union' && type.kind !== 'oneOf') return null;
    const variants = type.variants.map(staticStringLiterals);
    if (variants.some((variant) => variant === null)) return null;
    return [...new Set(variants.flatMap((variant) => variant ?? []))];
}

function stringMinimumLength(type: StaticType): number {
    if (type.kind === 'literal') {
        return typeof type.value === 'string' ? type.value.length : 0;
    }
    if (type.kind === 'constrained') {
        const asserted = type.assertions.minLength;
        return typeof asserted === 'number'
            ? asserted
            : stringMinimumLength(type.base);
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return Math.min(...type.variants.map(stringMinimumLength));
    }
    return 0;
}

function stringMaximumLength(type: StaticType): number | null {
    if (type.kind === 'literal') {
        return typeof type.value === 'string' ? type.value.length : null;
    }
    if (type.kind === 'constrained') {
        const asserted = type.assertions.maxLength;
        return typeof asserted === 'number'
            ? asserted
            : actualPatternMaximumLength(collectConstrainedAssertions(type))
                ?? stringMaximumLength(type.base);
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const maximums = type.variants.map(stringMaximumLength);
        return maximums.some((maximum) => maximum === null)
            ? null
            : Math.max(...maximums.filter((maximum): maximum is number =>
                maximum !== null
            ));
    }
    return null;
}

function concatenatedStringPattern(
    left: StaticType,
    right: StaticType,
): string | null {
    const leftLiterals = staticStringLiterals(left);
    const rightLiterals = staticStringLiterals(right);
    const leftPattern = staticStringPattern(left);
    const rightPattern = staticStringPattern(right);
    if (
        leftLiterals?.length === 1
        && rightPattern?.startsWith('^')
    ) {
        return `^${escapeRegularExpression(leftLiterals[0] ?? '')}${rightPattern.slice(1)}`;
    }
    if (
        rightLiterals?.length === 1
        && leftPattern?.endsWith('$')
    ) {
        return `${leftPattern.slice(0, -1)}${escapeRegularExpression(rightLiterals[0] ?? '')}$`;
    }
    return null;
}

function staticStringPattern(type: StaticType): string | null {
    if (type.kind === 'constrained') {
        return typeof type.assertions.pattern === 'string'
            ? type.assertions.pattern
            : staticStringPattern(type.base);
    }
    return null;
}

function escapeRegularExpression(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function inferDynamicIndex(
    receiver: InferredValue,
    key: InferredValue,
    node: ts.Expression,
    context: ExpressionContext,
): InferredValue {
    const array = requireArrayType(receiver.type);
    if (array !== null && isNumber(key.type)) {
        return {
            type: array.items,
            present: true,
            producer: receiver.producer,
            propertyProducers: new Map(),
        };
    }
    const object = requireObject(receiver.type);
    if (object !== null && isString(key.type)) {
        const candidates = [
            ...[...object.properties.values()].map((property) => property.type),
            ...(object.additional === null ? [] : [object.additional]),
        ];
        return {
            type: candidates.length === 0
                ? UNKNOWN_TYPE('dynamic index into empty object')
                : unionType(candidates),
            present: false,
            producer: receiver.producer,
            propertyProducers: new Map(),
        };
    }
    if (isString(receiver.type) && isNumber(key.type)) {
        return {
            type: STRING_TYPE,
            present: false,
            producer: receiver.producer,
            propertyProducers: new Map(),
        };
    }
    if (receiver.type.kind === 'unknown') {
        return {
            ...receiver,
            present: false,
        };
    }
    failExpression(
        context,
        `dynamic index is incompatible with ${describeType(receiver.type)} and `
            + describeType(key.type),
        receiver.producer,
        node,
    );
}

function expressionStaticPath(rawNode: ts.Expression): {readonly root: string; readonly segments: readonly (string | number)[]} | null {
    const node = unwrapExpression(rawNode);
    if (ts.isIdentifier(node)) return {root: node.text, segments: []};
    if (ts.isPropertyAccessExpression(node)) {
        const receiver = expressionStaticPath(node.expression);
        return receiver === null ? null : {...receiver, segments: [...receiver.segments, node.name.text]};
    }
    if (ts.isElementAccessExpression(node)) {
        const receiver = expressionStaticPath(node.expression);
        const segment = expressionLiteralPathKey(node.argumentExpression);
        return receiver === null || segment === null ? null : {...receiver, segments: [...receiver.segments, segment]};
    }
    return null;
}

function expressionLiteralPathKey(node: ts.Expression): string | number | null {
    const literal = staticExpressionLiteral(node);
    return typeof literal === 'string' || typeof literal === 'number' ? literal : null;
}

function collectConsequentGuardPaths(node: ts.Expression): GuardPaths {
    return collectGuardPaths(node, true);
}

function collectAlternateGuardPaths(node: ts.Expression): GuardPaths {
    return collectGuardPaths(node, false);
}

function collectGuardPaths(node: ts.Expression, truthy: boolean): GuardPaths {
    const present = new Set<string>();
    const nonNull = new Set<string>();
    const literals = new Map<string, StaticLiteralValue>();
    const excludedLiterals = new Map<
        string,
        Map<string, StaticLiteralValue>
    >();
    const merge = (guards: GuardPaths): void => {
        guards.present.forEach((path) => present.add(path));
        guards.nonNull.forEach((path) => nonNull.add(path));
        guards.literals.forEach((value, path) => literals.set(path, value));
        guards.excludedLiterals.forEach((values, path) => {
            const merged = excludedLiterals.get(path)
                ?? new Map<string, StaticLiteralValue>();
            values.forEach((value, key) => merged.set(key, value));
            excludedLiterals.set(path, merged);
        });
    };
    node = unwrapExpression(node);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return collectGuardPaths(node.operand, !truthy);
    if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind;
        if ((operator === ts.SyntaxKind.AmpersandAmpersandToken && truthy) || (operator === ts.SyntaxKind.BarBarToken && !truthy)) {
            merge(collectGuardPaths(node.left, truthy));
            merge(collectGuardPaths(node.right, truthy));
        } else if (operator === ts.SyntaxKind.InKeyword && truthy) {
            const key = staticExpressionLiteral(node.left);
            const receiver = expressionPathKey(node.right);
            if (typeof key === 'string' && receiver !== null) present.add(`${receiver}.${key}`);
        } else if ([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(operator)) {
            const binding = comparisonLiteralBinding(node.left, node.right);
            if (binding !== null) {
                present.add(binding.path);
                const equal = [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken].includes(operator) ? truthy : !truthy;
                if (equal) literals.set(binding.path, binding.value);
                else {
                    const values = excludedLiterals.get(binding.path) ?? new Map<string, StaticLiteralValue>();
                    values.set(stableJson(binding.value), binding.value);
                    excludedLiterals.set(binding.path, values);
                    if (binding.value === null) nonNull.add(binding.path);
                }
            }
        }
    } else if (truthy && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'has' && node.arguments.length === 1) {
        const path = expressionPathKey(node.arguments[0]);
        if (path !== null) present.add(path);
    }
    return {present, nonNull, literals, excludedLiterals};
}

function comparisonLiteralBinding(
    left: ts.Expression,
    right: ts.Expression,
): {readonly path: string; readonly value: StaticLiteralValue} | null {
    const rightLiteral = staticExpressionLiteral(right);
    const leftPath = rightLiteral === undefined ? null : expressionPathKey(left);
    if (leftPath !== null && rightLiteral !== undefined) {
        return {path: leftPath, value: rightLiteral};
    }
    const leftLiteral = staticExpressionLiteral(left);
    const rightPath = leftLiteral === undefined ? null : expressionPathKey(right);
    return rightPath === null || leftLiteral === undefined
        ? null
        : {path: rightPath, value: leftLiteral};
}

function staticExpressionLiteral(rawNode: ts.Expression): StaticLiteralValue | undefined {
    const node = unwrapExpression(rawNode);
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
        const value = staticExpressionLiteral(node.operand);
        if (typeof value === 'number') return -value;
    }
    return undefined;
}

function pathMatchesGuard(path: string, guards: ReadonlySet<string>): boolean {
    return [...guards].some((guard) =>
        path === guard || path.startsWith(`${guard}.`)
    );
}

function expressionPathKey(node: ts.Expression): string | null {
    const path = expressionStaticPath(node);
    return path === null
        ? null
        : [path.root, ...path.segments.map(String)].join('.');
}

function inferNamedCallExpression(
    name: string,
    args: readonly ts.Expression[],
    node: ts.Expression,
    context: ExpressionContext,
): InferredValue {
    if (name === 'workflowIndex') {
        const receiver = inferExpressionNode(callArgument(args, 0), context);
        const key = inferExpressionNode(callArgument(args, 1), context);
        return {...inferDynamicIndex(receiver, key, node, context), present: true};
    }
    if (name === 'dyn') return inferExpressionNode(callArgument(args, 0), context);
    if (name === 'has') {
        assertCallArgumentCount(name, args, node, 1, context);
        inferExpressionNode(callArgument(args, 0), context);
        return inferred(BOOLEAN_TYPE);
    }
    if (name === 'size') {
        assertCallArgumentCount(name, args, node, 1, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(value, context, 'size receiver');
        return inferred(NONNEGATIVE_SAFE_NUMBER_TYPE);
    }
    if (name === 'canonicalSha256') {
        assertCallArgumentCount(name, args, node, 1, context);
        assertExpressionPresent(
            inferExpressionNode(callArgument(args, 0), context),
            context,
            'canonicalSha256 argument',
        );
        return inferred(SHA256_DIGEST_STRING_TYPE);
    }
    if (name === 'requirePresent') {
        assertCallArgumentCount(name, args, node, 2, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        const message = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(message, context, 'requirePresent message');
        if (!isString(message.type)) {
            failExpression(context, 'requirePresent message must be a string', message.producer, node);
        }
        return inferred(withoutNull(value.type));
    }
    if (name === 'deterministicUuid') {
        assertCallArgumentCount(name, args, node, 1, context);
        assertExpressionPresent(
            inferExpressionNode(callArgument(args, 0), context),
            context,
            'deterministicUuid argument',
        );
        return inferred(UUID_V4_STRING_TYPE);
    }
    if (
        name === 'contains'
        || name === 'endsWith'
        || name === 'matches'
        || name === 'startsWith'
    ) {
        assertCallArgumentCount(name, args, node, 2, context);
        const receiver = inferExpressionNode(callArgument(args, 0), context);
        const argument = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(receiver, context, `${name} receiver`);
        assertExpressionPresent(argument, context, `${name} argument`);
        if (name === 'matches' && (!isString(receiver.type) || !isString(argument.type))) {
            failExpression(
                context,
                `matches requires strings, received ${describeType(receiver.type)} and `
                    + describeType(argument.type),
                null,
                node,
            );
        }
        return inferred(BOOLEAN_TYPE);
    }
    if (name === 'Boolean' || name === 'bool') {
        assertCallArgumentCount(name, args, node, 1, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(value, context, 'bool argument');
        return inferred(BOOLEAN_TYPE);
    }
    if (name === 'Number' || name === 'double' || name === 'int' || name === 'uint') {
        assertCallArgumentCount(name, args, node, 1, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(value, context, `${name} argument`);
        const truncates = name === 'int' || name === 'uint';
        const sourceMinimum = numericMinimum(value.type);
        const sourceMaximum = numericMaximum(value.type);
        const minimum = name === 'uint'
            ? Math.max(0, sourceMinimum === null ? 0 : Math.trunc(sourceMinimum))
            : truncates && sourceMinimum !== null ? Math.trunc(sourceMinimum) : sourceMinimum;
        const maximum = truncates && sourceMaximum !== null ? Math.trunc(sourceMaximum) : sourceMaximum;
        const base = truncates || isInteger(value.type) ? INTEGER_TYPE : NUMBER_TYPE;
        if (minimum === null && maximum === null) return inferred(base);
        const assertions = {
            ...(minimum === null ? {} : {minimum}),
            ...(maximum === null ? {} : {maximum}),
        };
        return inferred({kind: 'constrained', base, assertions, assertionKey: stableJson(assertions)});
    }
    if (name === 'String' || name === 'string') {
        assertCallArgumentCount(name, args, node, 1, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(value, context, 'string argument');
        return inferred(STRING_TYPE);
    }
    if (name === 'join') {
        assertCallArgumentCount(name, args, node, 2, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        const separator = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(collection, context, 'join collection');
        assertExpressionPresent(separator, context, 'join separator');
        const array = requireArrayType(collection.type);
        if (array === null || !isString(array.items) || !isString(separator.type)) {
            failExpression(
                context,
                'join requires a string array and string separator',
                collection.producer,
            );
        }
        return inferred(STRING_TYPE);
    }
    if (name === 'take') {
        assertCallArgumentCount(name, args, node, 2, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        const limit = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(collection, context, 'take collection');
        assertExpressionPresent(limit, context, 'take limit');
        const array = requireArrayType(collection.type);
        if (array === null || !isNumber(limit.type)) {
            failExpression(
                context,
                `take requires an array and numeric limit, received `
                    + `${describeType(collection.type)} and ${describeType(limit.type)}`,
                collection.producer,
                node,
            );
        }
        const literalLimit = workflowCollectionLimit(callArgument(args, 1));
        const maximum = Math.min(
            arrayMaximum(collection.type) ?? 1_000,
            literalLimit ?? 1_000,
        );
        return inferred(constrainArrayMaximum(
            arrayType(
                array.items,
                literalLimit === null ? 0 : Math.min(array.minItems, literalLimit),
            ),
            maximum,
        ));
    }
    if (name === 'requireMaxSize') {
        assertCallArgumentCount(name, args, node, 2, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        const limit = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(collection, context, 'requireMaxSize collection');
        assertExpressionPresent(limit, context, 'requireMaxSize limit');
        const array = requireArrayType(collection.type);
        if (array === null || !isNumber(limit.type)) {
            failExpression(
                context,
                'requireMaxSize requires an array and numeric limit',
                collection.producer,
                node,
            );
        }
        const literalLimit = workflowCollectionLimit(callArgument(args, 1));
        if (literalLimit === null) {
            failExpression(
                context,
                'requireMaxSize requires a literal integer limit from 0 to 1000',
                limit.producer,
                node,
            );
        }
        return inferred(constrainArrayMaximum(
            arrayType(array.items, array.minItems),
            Math.min(arrayMaximum(collection.type) ?? 1_000, literalLimit),
        ));
    }
    if (name === 'compact') {
        assertCallArgumentCount(name, args, node, 1, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(collection, context, 'compact collection');
        const array = requireArrayType(collection.type);
        if (array === null) {
            failExpression(
                context,
                `compact requires an array, received ${describeType(collection.type)}`,
                collection.producer,
                node,
            );
        }
        return inferred(preserveArrayMaximum(
            arrayType(
                withoutNull(array.items),
                typeMayBeNull(array.items) ? 0 : array.minItems,
            ),
            collection.type,
        ));
    }
    if (name === 'concat') {
        assertCallArgumentCount(name, args, node, 2, context);
        const left = inferExpressionNode(callArgument(args, 0), context);
        const right = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(left, context, 'concat left collection');
        assertExpressionPresent(right, context, 'concat right collection');
        const leftArray = requireArrayType(left.type);
        const rightArray = requireArrayType(right.type);
        if (leftArray === null || rightArray === null) {
            failExpression(
                context,
                `concat requires two arrays, received ${describeType(left.type)} and `
                    + describeType(right.type),
                leftArray === null ? left.producer : right.producer,
                node,
            );
        }
        const leftMaximum = arrayMaximum(left.type);
        const rightMaximum = arrayMaximum(right.type);
        const maximum = leftMaximum === null || rightMaximum === null
            ? 1_000
            : Math.min(1_000, leftMaximum + rightMaximum);
        return inferred(constrainArrayMaximum(
            arrayType(
                unionType([leftArray.items, rightArray.items]),
                Math.min(1_000, leftArray.minItems + rightArray.minItems),
            ),
            maximum,
        ));
    }
    if (name === 'flattenOne') {
        assertCallArgumentCount(name, args, node, 1, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(collection, context, 'flattenOne collection');
        const outer = requireArrayType(collection.type);
        const inner = outer === null ? null : requireArrayType(outer.items);
        if (outer === null || inner === null) {
            failExpression(
                context,
                `flattenOne requires an array of arrays, received `
                    + describeType(collection.type),
                collection.producer,
                node,
            );
        }
        const outerMaximum = arrayMaximum(collection.type);
        const innerMaximum = arrayMaximum(outer.items);
        const maximum = outerMaximum === null || innerMaximum === null
            ? 1_000
            : Math.min(1_000, outerMaximum * innerMaximum);
        return inferred(constrainArrayMaximum(
            arrayType(
                inner.items,
                Math.min(1_000, outer.minItems * inner.minItems),
            ),
            maximum,
        ));
    }
    if (name === 'enumerate') {
        assertCallArgumentCount(name, args, node, 1, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(collection, context, 'enumerate collection');
        const array = requireArrayType(collection.type);
        if (array === null) {
            failExpression(
                context,
                `enumerate requires an array, received ${describeType(collection.type)}`,
                collection.producer,
                node,
            );
        }
        return inferred(preserveArrayMaximum(arrayType(objectType({
            index: requiredProperty(INTEGER_TYPE),
            value: requiredProperty(array.items),
        }, null), array.minItems), collection.type));
    }
    if (name === 'requireNonEmpty') {
        assertCallArgumentCount(name, args, node, 1, context);
        const collection = inferExpressionNode(callArgument(args, 0), context);
        assertExpressionPresent(collection, context, 'requireNonEmpty collection');
        const array = requireArrayType(collection.type);
        if (array === null) {
            failExpression(
                context,
                `requireNonEmpty requires an array, received ${describeType(collection.type)}`,
                collection.producer,
                node,
            );
        }
        return inferred(preserveArrayMaximum(
            arrayType(array.items, Math.max(1, array.minItems)),
            collection.type,
        ));
    }
    if (name === 'mergeShallow') {
        assertCallArgumentCount(name, args, node, 2, context);
        const left = inferExpressionNode(callArgument(args, 0), context);
        const right = inferExpressionNode(callArgument(args, 1), context);
        assertExpressionPresent(left, context, 'mergeShallow left object');
        assertExpressionPresent(right, context, 'mergeShallow right object');
        const leftObject = requireObject(left.type);
        const rightObject = requireObject(right.type);
        if (leftObject === null || rightObject === null) {
            failExpression(
                context,
                `mergeShallow requires two objects, received ${describeType(left.type)} and `
                    + describeType(right.type),
                leftObject === null ? left.producer : right.producer,
                node,
            );
        }
        return inferred(mergeShallowStaticObjects(leftObject, rightObject));
    }

    if (name === 'charAt' || name === 'indexOf' || name === 'lastIndexOf') {
        assertCallArgumentCount(name, args, node, 2, context);
        for (const argument of args) {
            assertExpressionPresent(
                inferExpressionNode(argument, context),
                context,
                `${name} argument`,
            );
        }
        return inferred(name === 'charAt' ? STRING_TYPE : NUMBER_TYPE);
    }
    if (name === 'encodeURIComponent') {
        assertCallArgumentCount(name, args, node, 1, context);
        assertExpressionPresent(
            inferExpressionNode(callArgument(args, 0), context),
            context,
            `${name} receiver`,
        );
        return inferred(STRING_TYPE);
    }
    if (name === 'toLowerCase' || name === 'trim' || name === 'toUpperCase') {
        assertCallArgumentCount(name, args, node, 1, context);
        assertExpressionPresent(
            inferExpressionNode(callArgument(args, 0), context),
            context,
            `${name} receiver`,
        );
        return inferred(STRING_TYPE);
    }
    if (name === 'replace') {
        assertCallArgumentCount(name, args, node, 3, context);
        for (const argument of args) {
            assertExpressionPresent(
                inferExpressionNode(argument, context),
                context,
                `${name} argument`,
            );
        }
        return inferred(STRING_TYPE);
    }
    if (name === 'truncateUtf8') {
        assertCallArgumentCount(name, args, node, 3, context);
        const value = inferExpressionNode(callArgument(args, 0), context);
        const limit = inferExpressionNode(callArgument(args, 1), context);
        const suffix = inferExpressionNode(callArgument(args, 2), context);
        for (const argument of [value, limit, suffix]) {
            assertExpressionPresent(argument, context, `${name} argument`);
        }
        const maximum = workflowTruncationLimit(callArgument(args, 1));
        if (maximum === null) return inferred(STRING_TYPE);
        const suffixLiterals = staticStringLiterals(suffix.type);
        const nonEmpty = maximum > 0
            && stringMinimumLength(value.type) > 0
            && suffixLiterals !== null
            && suffixLiterals.every((literal) => literal.length > 0);
        const assertions = {
            ...(nonEmpty ? {minLength: 1} : {}),
            maxLength: maximum,
        };
        return inferred({
            kind: 'constrained',
            base: STRING_TYPE,
            assertions,
            assertionKey: stableJson(assertions),
        });
    }
    if (name === 'split') {
        if (args.length !== 2 && args.length !== 3) {
            failExpression(
                context,
                `split requires two or three arguments, received ${args.length}`,
                null,
                node,
            );
        }
        for (const argument of args) {
            assertExpressionPresent(
                inferExpressionNode(argument, context),
                context,
                'split argument',
            );
        }
        return inferred(arrayType(STRING_TYPE));
    }
    if (name === 'substring') {
        if (args.length !== 2 && args.length !== 3) {
            failExpression(
                context,
                `substring requires two or three arguments, received ${args.length}`,
                null,
                node,
            );
        }
        const values = args.map((argument) =>
            inferExpressionNode(argument, context)
        );
        for (const value of values) {
            assertExpressionPresent(value, context, 'substring argument');
        }
        const start = staticNumericValue(callArgument(args, 1));
        const end = args.length === 3
            ? staticNumericValue(callArgument(args, 2))
            : null;
        const receiverMaximum = stringMaximumLength(values[0]?.type ?? STRING_TYPE);
        const maximum = start === null
            ? null
            : end === null
                ? receiverMaximum === null ? null : Math.max(0, receiverMaximum - start)
                : Math.max(0, end - start);
        if (maximum === null) return inferred(STRING_TYPE);
        const assertions = {maxLength: maximum};
        return inferred({
            kind: 'constrained',
            base: STRING_TYPE,
            assertions,
            assertionKey: stableJson(assertions),
        });
    }
    return inferWithTypeScript(node, context);
}

function inferWorkflowSelectorExpression(name: string, node: ts.CallExpression, context: ExpressionContext): InferredValue {
    if (node.arguments.length < 2) return inferWithTypeScript(node, context);
    const receiver = node.arguments[0];
    const selector = node.arguments[1];
    const collection = inferExpressionNode(receiver, context);
    const array = requireArrayType(collection.type);
    if (array === null) return inferWithTypeScript(node, context);
    const key = inferCallback(selector, array.items, context);
    if (key === null) return inferWithTypeScript(node, context);
    if (name === 'sumBy') {
        const assertions = {minimum: (numericMinimum(key.type) ?? -1) >= 0 ? 0 : -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER};
        return inferred({kind: 'constrained', base: isInteger(key.type) ? INTEGER_TYPE : NUMBER_TYPE, assertions, assertionKey: stableJson(assertions)});
    }
    if (name === 'associateBy') {
        const value = node.arguments.length < 3 ? null : inferCallback(node.arguments[2], array.items, context);
        return value === null ? inferWithTypeScript(node, context) : inferred(objectType({}, value.type));
    }
    if (name === 'indexBy') return inferred(objectType({}, array.items));
    return inferred(preserveArrayMaximum(arrayType(array.items, name === 'sortBy' ? array.minItems : Math.min(1, array.minItems)), collection.type));
}

function workflowCollectionLimit(node: ts.Expression): number | null {
    const value = staticExpressionLiteral(node);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1000 ? value : null;
}

function workflowTruncationLimit(node: ts.Expression): number | null {
    const value = staticExpressionLiteral(node);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
}

function staticNumericValue(node: ts.Expression): number | null {
    const value = staticExpressionLiteral(node);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function inferCallback(node: ts.Expression, item: StaticType, context: ExpressionContext): InferredValue | null {
    if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
    if (ts.isBlock(node.body)) return null;
    const locals = new Map(context.locals);
    for (const [index, parameter] of node.parameters.entries()) {
        if (!ts.isIdentifier(parameter.name)) return null;
        locals.set(parameter.name.text, inferred(index === 0 ? item : index === 1 ? INTEGER_TYPE : arrayType(item)));
    }
    return inferExpressionNode(node.body, {...context, locals});
}

function inferArrayCallbackExpression(name: string, receiver: ts.Expression, node: ts.CallExpression, context: ExpressionContext): InferredValue {
    const collection = inferExpressionNode(receiver, context);
    const array = requireArrayType(collection.type);
    const callback = node.arguments[0];
    if (array === null || node.arguments.length === 0) return inferWithTypeScript(node, context);
    const value = inferCallback(callback, array.items, context);
    if (value === null) return inferWithTypeScript(node, context);
    if (name === 'every' || name === 'some') return inferred(BOOLEAN_TYPE);
    if (name === 'find') return {...inferred(array.items), present: false};
    if (name === 'map') return inferred(preserveArrayMaximum(arrayType(value.type, array.minItems), collection.type));
    if (name === 'flatMap') {
        const nested = requireArrayType(value.type);
        return nested === null ? inferWithTypeScript(node, context) : inferred(arrayType(nested.items, array.minItems * nested.minItems));
    }
    const binder = (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ? (callback.parameters.length === 0 ? undefined : callback.parameters[0].name) : undefined;
    const predicate = (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && !ts.isBlock(callback.body) ? callback.body : undefined;
    return inferred(preserveArrayMaximum(arrayType(binder !== undefined && ts.isIdentifier(binder) && predicate !== undefined
        ? narrowFilteredItemType(array.items, binder.text, predicate) : array.items), collection.type));
}

function narrowFilteredItemType(
    itemType: StaticType,
    binder: string,
    predicate: ts.Expression,
): StaticType {
    const guards = collectConsequentGuardPaths(predicate);
    let narrowed = itemType;
    for (const path of guards.present) {
        const segments = path.split('.');
        if (segments[0] !== binder || segments.length < 2) continue;
        narrowed = narrowStaticTypeByPresencePath(
            narrowed,
            segments.slice(1),
            guards.nonNull.has(path),
        );
    }
    return narrowed;
}

function narrowStaticTypeByPresencePath(
    type: StaticType,
    segments: readonly string[],
    nonNull: boolean,
): StaticType {
    if (segments.length === 0) return nonNull ? withoutNull(type) : type;
    if (type.kind === 'constrained') {
        return {...type, base: narrowStaticTypeByPresencePath(type.base, segments, nonNull)};
    }
    if (type.kind === 'union') {
        return unionType(type.variants.map((variant) =>
            narrowStaticTypeByPresencePath(variant, segments, nonNull)
        ));
    }
    if (type.kind === 'oneOf') {
        return oneOfType(type.variants.map((variant) =>
            narrowStaticTypeByPresencePath(variant, segments, nonNull)
        ));
    }
    if (type.kind !== 'object') return type;
    const name = segments[0];
    const rest = segments.slice(1);
    const existing = type.properties.get(name);
    if (existing === undefined && type.additional === null) return type;
    const property = existing ?? {
        type: type.additional ?? UNKNOWN_TYPE(`property ${name} has no static type`),
        required: false,
        defaulted: false,
    };
    const properties: Record<string, StaticProperty> = {};
    for (const [propertyName, value] of type.properties) properties[propertyName] = value;
    properties[name] = {
        ...property,
        type: narrowStaticTypeByPresencePath(property.type, rest, nonNull),
        required: true,
    };
    return objectType(properties, type.additional);
}

function assertCallArgumentCount(
    name: string,
    args: readonly ts.Expression[],
    node: ts.Expression,
    expected: number,
    context: ExpressionContext,
): void {
    if (args.length !== expected) {
        failExpression(
            context,
            `${name} requires exactly ${expected} arguments, received ${args.length}`,
            null,
            node,
        );
    }
}

function callArgument(
    args: readonly ts.Expression[],
    index: number,
): ts.Expression {
    return args[index];
}

function assertExpressionPresent(
    value: InferredValue,
    context: ExpressionContext,
    consumer: string,
): void {
    if (value.present) return;
    fail({
        context: context.validation,
        step: context.step,
        producer: value.producer,
        consumer,
        fieldPath: context.fieldPath,
        reason: 'value may be missing',
    });
}

function failExpression(
    context: ExpressionContext,
    reason: string,
    producer: string | null = null,
    node?: ts.Expression,
): never {
    fail({
        context: context.validation,
        step: context.step,
        producer,
        consumer: 'expression',
        fieldPath: context.fieldPath,
        reason: node === undefined
            ? reason
            : `${reason} at JavaScript offsets ${node.pos}-${node.end}`,
    });
}

function withoutNull(type: StaticType): StaticType {
    if (type.kind === 'null') return NEVER_TYPE;
    if (type.kind === 'constrained') {
        const base = withoutNull(type.base);
        return base.kind === 'never' ? NEVER_TYPE : {...type, base};
    }
    if (type.kind === 'union') return unionType(type.variants.map(withoutNull));
    if (type.kind === 'oneOf') return oneOfType(type.variants.map(withoutNull));
    return type;
}

function withoutLiteral(type: StaticType, excluded: StaticLiteralValue): StaticType {
    if (type.kind === 'literal') {
        return Object.is(type.value, excluded) ? NEVER_TYPE : type;
    }
    if (type.kind === 'null') return excluded === null ? NEVER_TYPE : type;
    if (type.kind === 'string' && excluded === '') {
        const assertions = {minLength: 1};
        return {
            kind: 'constrained',
            base: STRING_TYPE,
            assertions,
            assertionKey: stableJson(assertions),
        };
    }
    if (type.kind === 'constrained') {
        const base = withoutLiteral(type.base, excluded);
        return base.kind === 'never' ? NEVER_TYPE : {...type, base};
    }
    if (type.kind === 'union') {
        return unionType(type.variants.map((variant) =>
            withoutLiteral(variant, excluded)
        ));
    }
    if (type.kind === 'oneOf') {
        return oneOfType(type.variants.map((variant) =>
            withoutLiteral(variant, excluded)
        ));
    }
    return type;
}

function inferPath(
    root: string,
    segments: readonly (string | number)[],
    context: ExpressionContext,
): InferredValue {
    let current: InferredValue;
    const local = context.locals.get(root);
    if (local !== undefined) {
        current = local;
    } else if (root === 'inputs') {
        current = {
            type: context.validation.inputType,
            present: true,
            producer: 'inputs',
            propertyProducers: new Map(),
        };
    } else if (root === 'steps') {
        const [stepName, member, ...rest] = segments;
        if (typeof stepName !== 'string') {
            return unknownPath(context, 'steps path must name a literal step');
        }
        if (!context.validation.nodesById.has(stepName)) {
            return unknownPath(context, `references unknown step "${stepName}"`);
        }
        if (member === 'sessionRef') {
            current = stepSessionReference(context.validation, stepName);
            current = narrowValueByLiteralGuards(
                current,
                `steps.${stepName}.sessionRef`,
                context,
            );
            return narrowPathValue(
                resolvePathSegments(current, rest, context),
                root,
                segments,
                context,
            );
        }
        if (member === 'runtime') {
            return narrowPathValue(resolvePathSegments(stepRuntime(stepName), rest, context), root, segments, context);
        }
        if (member === 'execution') {
            current = stepToolExecution(context.validation, stepName);
            current = narrowValueByLiteralGuards(
                current,
                `steps.${stepName}.execution`,
                context,
            );
            return narrowPathValue(
                resolvePathSegments(current, rest, context),
                root,
                segments,
                context,
            );
        }
        if (member === 'outcome') {
            current = stepOutcome(context.validation, stepName);
            current = narrowValueByLiteralGuards(
                current,
                `steps.${stepName}.outcome`,
                context,
            );
            return narrowPathValue(
                resolvePathSegments(current, rest, context),
                root,
                segments,
                context,
            );
        }
        if (member === 'report') {
            if (context.validation.nodesById.get(stepName)?.toolDescriptor?.effect
                !== 'mutation') {
                return unknownPath(
                    context,
                    `steps.${stepName}.report exists only on mutation Tool steps`,
                );
            }
            current = stepMutationReport(context.validation, stepName);
            current = narrowValueByLiteralGuards(
                current,
                `steps.${stepName}.report`,
                context,
            );
            return narrowPathValue(
                resolvePathSegments(current, rest, context),
                root,
                segments,
                context,
            );
        }
        if (member !== 'output') {
            return unknownPath(
                context,
                `steps.${stepName} must select output, outcome, report, execution, runtime or sessionRef`,
            );
        }
        current = stepOutput(context.validation, stepName);
        current = narrowValueByLiteralGuards(
            current,
            `steps.${stepName}.output`,
            context,
        );
        return narrowPathValue(
            resolvePathSegments(current, rest, context),
            root,
            segments,
            context,
        );
    } else if (root === 'item') {
        if (context.item === null) return unknownPath(context, 'item is only available inside forEach');
        current = context.item;
    } else if (root === 'index') {
        if (!context.indexAvailable) return unknownPath(context, 'index is only available inside forEach');
        current = inferred(INTEGER_TYPE);
    } else if (root === 'run') {
        current = inferred(objectType({
            id: requiredProperty(UUID_V4_STRING_TYPE),
            workflowName: requiredProperty(SEMANTIC_IDENTIFIER_STRING_TYPE),
            startedAt: requiredProperty(RFC3339_STRING_TYPE),
        }, null));
    } else if (root === 'context' || root === 'session') {
        current = inferred(UNKNOWN_TYPE(`${root} has no static data contract`));
    } else {
        return unknownPath(context, `unsupported expression root "${root}"`);
    }
    current = narrowValueByLiteralGuards(current, root, context);
    return narrowPathValue(
        resolvePathSegments(current, segments, context),
        root,
        segments,
        context,
    );
}

function narrowValueByLiteralGuards(
    value: InferredValue,
    prefix: string,
    context: ExpressionContext,
): InferredValue {
    let type = value.type;
    for (const [path, literal] of context.literalNarrowedPaths) {
        if (!path.startsWith(`${prefix}.`)) continue;
        const segments = path.slice(prefix.length + 1).split('.');
        type = narrowStaticTypeAtPath(type, segments, literalType(literal)) ?? NEVER_TYPE;
    }
    for (const [path, literals] of context.excludedLiteralPaths) {
        if (!path.startsWith(`${prefix}.`)) continue;
        const segments = path.slice(prefix.length + 1).split('.');
        for (const literal of literals.values()) {
            type = excludeStaticLiteralAtPath(type, segments, literal) ?? NEVER_TYPE;
        }
    }
    return {...value, type};
}

function narrowPathValue(
    value: InferredValue,
    root: string,
    segments: readonly (string | number)[],
    context: ExpressionContext,
): InferredValue {
    const path = [root, ...segments.map(String)].join('.');
    const literal = context.literalNarrowedPaths.get(path);
    const excluded = context.excludedLiteralPaths.get(path);
    const baseType = context.nonNullNarrowedPaths.has(path)
        ? withoutNull(value.type)
        : value.type;
    return {
        ...value,
        type: literal === undefined
            ? [...(excluded?.values() ?? [])].reduce(withoutLiteral, baseType)
            : literalType(literal),
        present: value.present || pathMatchesGuard(path, context.presenceNarrowedPaths),
    };
}

function withGuardNarrowings(
    context: ExpressionContext,
    guards: GuardPaths,
): ExpressionContext {
    const excludedLiteralPaths = new Map(context.excludedLiteralPaths);
    guards.excludedLiterals.forEach((values, path) => {
        const merged = new Map(excludedLiteralPaths.get(path) ?? []);
        values.forEach((value, key) => merged.set(key, value));
        excludedLiteralPaths.set(path, merged);
    });
    return {
        ...context,
        presenceNarrowedPaths: new Set([
            ...context.presenceNarrowedPaths,
            ...guards.present,
        ]),
        nonNullNarrowedPaths: new Set([
            ...context.nonNullNarrowedPaths,
            ...guards.nonNull,
        ]),
        literalNarrowedPaths: new Map([
            ...context.literalNarrowedPaths,
            ...guards.literals,
        ]),
        excludedLiteralPaths,
    };
}

function stepRuntime(stepId: string): InferredValue {
    return {
        type: objectType({finishedAt: requiredProperty(unionType([RFC3339_STRING_TYPE, NULL_TYPE]))}, null),
        present: true,
        producer: `steps.${stepId}.runtime`,
        propertyProducers: new Map(),
    };
}

function stepSessionReference(
    context: ValidationContext,
    stepId: string,
): InferredValue {
    const node = context.nodesById.get(stepId);
    const producer = `steps.${stepId}.sessionRef`;
    if (node === undefined || !('agent' in node.definition)) {
        return {
            type: NULL_TYPE,
            present: true,
            producer,
            propertyProducers: new Map(),
        };
    }
    const session = node.definition.session;
    const conditional = (
        ('when' in node.definition && node.definition.when !== undefined)
        || context.conditionalControlTargets.has(stepId)
    );
    if (session === undefined || session.policy === 'disabled') {
        return {
            type: NULL_TYPE,
            present: true,
            producer,
            propertyProducers: new Map(),
        };
    }
    const required = (session.policy ?? 'prefer') === 'required';
    return {
        type: required && !conditional
            ? STRING_TYPE
            : unionType([STRING_TYPE, NULL_TYPE]),
        present: true,
        producer,
        propertyProducers: new Map(),
    };
}

function stepToolExecution(
    context: ValidationContext,
    stepId: string,
): InferredValue {
    const node = context.nodesById.get(stepId);
    const producer = `steps.${stepId}.execution`;
    if (node?.toolDescriptor?.effect !== 'mutation') {
        return {
            type: NULL_TYPE,
            present: true,
            producer,
            propertyProducers: new Map(),
        };
    }
    const toolId = 'tool' in node.definition
        ? literalType(node.definition.tool)
        : WORKFLOW_TOOL_ID_STRING_TYPE;
    const actionRef = objectType({
        actionSetId: requiredProperty(UUID_V4_STRING_TYPE),
        actionId: requiredProperty(literalType('invoke')),
        toolId: requiredProperty(toolId),
        requestDigest: requiredProperty(SHA256_DIGEST_STRING_TYPE),
    }, null);
    const failure = objectType({
        code: requiredProperty(WORKFLOW_TOOL_FAILURE_CODE_STRING_TYPE),
        message: requiredProperty(WORKFLOW_TOOL_FAILURE_MESSAGE_STRING_TYPE),
    }, null);
    const execution = oneOfType([
        objectType({
            state: requiredProperty(literalType('applied')),
            actionRef: requiredProperty(actionRef),
            failure: requiredProperty(NULL_TYPE),
            recovery: requiredProperty(NULL_TYPE),
        }, null),
        objectType({
            state: requiredProperty(literalType('not_applied')),
            actionRef: requiredProperty(unionType([actionRef, NULL_TYPE])),
            failure: requiredProperty(failure),
            recovery: requiredProperty(NULL_TYPE),
        }, null),
        objectType({
            state: requiredProperty(literalType('recovery_required')),
            actionRef: requiredProperty(actionRef),
            failure: requiredProperty(NULL_TYPE),
            recovery: requiredProperty(objectType({
                authoritativeLookup: requiredProperty(unionType([
                    WORKFLOW_RECOVERY_LOOKUP_STRING_TYPE,
                    NULL_TYPE,
                ])),
            }, null)),
        }, null),
    ]);
    return {
        type: execution,
        present: true,
        producer,
        propertyProducers: new Map(),
    };
}

/**
 * `steps.<id>.report` — the engine-owned flat projection of the execution
 * envelope, shaped exactly like `sprout://contracts/mutation-report`. Kept in
 * sync by hand with `MutationReportSchema` in the SDK and with
 * `projectWorkflowMutationReport`; `mutation-report-contract.test.ts` fails if
 * the three drift apart.
 */
function stepMutationReport(
    context: ValidationContext,
    stepId: string,
): InferredValue {
    const node = context.nodesById.get(stepId);
    const toolId = node !== undefined && 'tool' in node.definition
        ? literalType(node.definition.tool)
        : WORKFLOW_TOOL_ID_STRING_TYPE;
    const actionRef = objectType({
        actionSetId: requiredProperty(UUID_V4_STRING_TYPE),
        actionId: requiredProperty(literalType('invoke')),
        toolId: requiredProperty(toolId),
        requestDigest: requiredProperty(SHA256_DIGEST_STRING_TYPE),
    }, null);
    return {
        type: objectType({
            status: requiredProperty(unionType([
                literalType('applied'),
                literalType('not_applied'),
                literalType('recovery_required'),
                literalType('skipped'),
            ])),
            errorCode: requiredProperty(unionType([
                WORKFLOW_TOOL_FAILURE_CODE_STRING_TYPE,
                NULL_TYPE,
            ])),
            errorMessage: requiredProperty(unionType([
                WORKFLOW_TOOL_FAILURE_MESSAGE_STRING_TYPE,
                NULL_TYPE,
            ])),
            actionRefs: requiredProperty(arrayType(actionRef)),
        }, null),
        present: true,
        producer: `steps.${stepId}.report`,
        propertyProducers: new Map(),
    };
}

function stepOutcome(
    context: ValidationContext,
    stepId: string,
): InferredValue {
    const output = stepOutput(context, stepId);
    const execution = stepToolExecution(context, stepId);
    return {
        type: objectType({
            output: requiredProperty(output.type),
            execution: requiredProperty(execution.type),
            failure: requiredProperty(unionType([objectType({
                code: requiredProperty(STRING_TYPE),
                message: requiredProperty(STRING_TYPE),
            }, null), NULL_TYPE])),
        }, null),
        present: true,
        producer: `steps.${stepId}.outcome`,
        propertyProducers: new Map([
            ['output', output.producer ?? `steps.${stepId}.output`],
            ['execution', execution.producer ?? `steps.${stepId}.execution`],
        ]),
    };
}

function compiledMutationTool(
    node: CompiledWorkflowNode | undefined,
): Readonly<{onFailure: 'fail' | 'return'}> | null {
    if (node?.kind !== 'tool' || node.toolDescriptor?.effect !== 'mutation') {
        return null;
    }
    const definition = node.definition as Readonly<{
        mutation?: Readonly<{onFailure?: 'fail' | 'return'}>;
    }>;
    return {
        onFailure: definition.mutation?.onFailure ?? 'fail',
    };
}

function resolvePathSegments(
    initial: InferredValue,
    segments: readonly (string | number)[],
    context: ExpressionContext,
): InferredValue {
    let current = initial;
    for (const segment of segments) {
        const property = staticProperty(current.type, segment);
        if (property === null) {
            return unknownPath(
                context,
                `path segment ${JSON.stringify(segment)} cannot exist on ${describeType(current.type)}`,
            );
        }
        current = {
            type: property.type,
            present: current.present && property.required,
            producer: current.producer,
            propertyProducers: new Map(),
        };
    }
    return current;
}

function unknownPath(context: ExpressionContext, reason: string): InferredValue {
    fail({
        context: context.validation,
        step: context.step,
        producer: null,
        consumer: 'expression',
        fieldPath: context.fieldPath,
        reason,
    });
}

function stepOutput(context: ValidationContext, stepId: string): InferredValue {
    const cached = context.outputTypes.get(stepId);
    if (cached !== undefined) return cached;
    if (context.resolvingOutputs.has(stepId)) {
        return inferred(UNKNOWN_TYPE(`cyclic output dependency at step "${stepId}"`));
    }
    const node = context.nodesById.get(stepId);
    if (node === undefined) return inferred(UNKNOWN_TYPE(`unknown step "${stepId}"`));
    context.resolvingOutputs.add(stepId);
    const step = node.definition;
    let output: InferredValue;
    const mutationTool = compiledMutationTool(node);
    if (mutationTool !== null) {
        const toolDescriptor = node.toolDescriptor;
        if (toolDescriptor?.effect !== 'mutation') {
            output = inferred(UNKNOWN_TYPE(`mutation Tool step "${stepId}" has no descriptor`));
        } else {
            output = inferred(mutationTool.onFailure === 'return'
                ? unionType([
                    context.contracts.contract(toolDescriptor.output.contractId),
                    NULL_TYPE,
                ])
                : context.contracts.contract(toolDescriptor.output.contractId));
        }
    } else if ('outputSchema' in step && step.outputSchema !== undefined) {
        output = inferred(context.contracts.contract(step.outputSchema));
    } else if ('select' in step) {
        output = mergeWorkflowValueSelectBranches(inferWorkflowValueSelectRows(
            context,
            step.id,
            step.select,
            `$.steps[${node.ordinal}].select`,
        ));
    } else if ('value' in step) {
        output = inferValue(
            step.value,
            assertionNarrowedExpressionContext(
                context,
                step,
                `$.steps[${node.ordinal}].value`,
            ),
        );
    } else if ('workflow' in step) {
        output = inferred(context.contracts.contract(
            requireWorkflow(context, step.workflow).graph.outputSchema,
        ));
    } else if ('forEach' in step) {
        const childOutput = context.contracts.contract(
            requireWorkflow(context, step.forEach.workflow).graph.outputSchema,
        );
        output = inferred(objectType({
            completed: requiredProperty(arrayType(objectType({
                key: requiredProperty(STRING_TYPE),
                output: requiredProperty(childOutput),
            }, null))),
            missingKeys: requiredProperty(arrayType(STRING_TYPE)),
        }, null));
    } else if ('repeat' in step) {
        const childOutput = context.contracts.contract(
            requireWorkflow(context, step.repeat.workflow).graph.outputSchema,
        );
        output = inferred(objectType({
            accumulator: requiredProperty(childOutput),
            iterations: requiredProperty(INTEGER_TYPE),
            maxIterationsReached: requiredProperty(BOOLEAN_TYPE),
        }, null));
    } else if ('branch' in step) {
        const variants = step.branch.cases.map((branchCase) =>
            branchTargetOutputType(
                context,
                branchCase.target,
                literalType(branchCase.value),
            )
        );
        if (step.branch.default !== undefined) {
            const discriminator = inferExpressionString(
                step.branch.value,
                expressionContext(
                    context,
                    step.id,
                    `$.steps[${node.ordinal}].branch.value`,
                ),
            );
            variants.push(branchTargetOutputType(
                context,
                step.branch.default,
                discriminator.type,
            ));
        }
        output = inferred(unionType(variants));
    } else if ('questionSet' in step) {
        output = inferred(workflowQuestionSetOutputType());
    } else {
        output = inferred(UNKNOWN_TYPE(`step "${stepId}" has no declared output schema`));
    }
    if (
        ('when' in step && step.when !== undefined)
        || ('onFailure' in step && step.onFailure === 'return')
        || ('questionSet' in step && step.questionSet.when !== undefined)
        || ('questionSet' in step && step.questionSet.onTimeout === 'return')
        || context.conditionalControlTargets.has(stepId)
    ) {
        output = {
            ...output,
            type: unionType([output.type, NULL_TYPE]),
            present: true,
        };
    }
    context.resolvingOutputs.delete(stepId);
    context.outputTypes.set(stepId, output);
    return output;
}

function branchTargetOutputType(
    context: ValidationContext,
    target: Extract<WorkflowStep, {branch: unknown}>['branch']['cases'][number]['target'],
    discriminator: StaticType,
): StaticType {
    if ('step' in target) {
        return objectType({
            value: requiredProperty(discriminator),
            targetStepId: requiredProperty(literalType(target.step)),
        }, null);
    }
    return objectType({
        value: requiredProperty(discriminator),
        workflow: requiredProperty(literalType(target.workflow)),
        result: requiredProperty(context.contracts.contract(
            requireWorkflow(context, target.workflow).graph.outputSchema,
        )),
    }, null);
}

function workflowQuestionSetOutputType(): StaticType {
    return objectType({
        questionSetId: requiredProperty(STRING_TYPE),
        questionSetRevision: requiredProperty(INTEGER_TYPE),
        answers: requiredProperty(arrayType(objectType({
            answerId: requiredProperty(STRING_TYPE),
            answerOrdinal: requiredProperty(INTEGER_TYPE),
            waitRequestId: requiredProperty(STRING_TYPE),
            responderUserId: requiredProperty(unionType([STRING_TYPE, NULL_TYPE])),
            response: requiredProperty(unionType([NULL_TYPE, STRING_TYPE, NUMBER_TYPE, BOOLEAN_TYPE, arrayType(UNKNOWN_TYPE('JSON array item')), objectType({}, UNKNOWN_TYPE('JSON object value'))])),
        }, null), 1)),
    }, null);
}

function requireWorkflow(
    context: ValidationContext,
    workflowName: string,
): WorkflowDefinition {
    const child = context.workflows.get(workflowName);
    if (child !== undefined) return child;
    fail({
        context,
        step: null,
        producer: null,
        consumer: workflowName,
        fieldPath: '$',
        reason: `child workflow "${workflowName}" is not registered`,
    });
}

function assertCompatible(input: {
    readonly context: ValidationContext;
    readonly step: string | null;
    readonly actual: InferredValue;
    readonly expected: StaticType;
    readonly consumer: string;
    readonly fieldPath: string;
}): void {
    if (!input.actual.present) {
        fail({
            ...input,
            producer: input.actual.producer,
            reason: 'value may be missing',
        });
    }
    const mismatch = typeMismatch(input.actual.type, input.expected);
    if (mismatch === null) return;
    const producer = mismatch.path.length > 0
        ? input.actual.propertyProducers.get(mismatch.path[0] ?? '') ?? input.actual.producer
        : input.actual.producer;
    fail({
        context: input.context,
        step: input.step,
        producer: producer ?? null,
        consumer: consumerPath(input.consumer, mismatch.path),
        fieldPath: appendPath(input.fieldPath, mismatch.path),
        reason: mismatch.reason,
    });
}

function typeMismatch(actual: StaticType, expected: StaticType): TypeMismatch | null {
    if (actual === expected) return null;
    if (staticTypeIdentity(actual) === staticTypeIdentity(expected)) return null;
    if (expected.kind === 'unknown') return null;
    if (actual.kind === 'never') return null;
    if (actual.kind === 'unknown') {
        return {path: [], reason: `producer contract is unknown: ${actual.reason}`};
    }
    if (expected.kind === 'constrained') {
        if (
            actual.kind === 'literal'
            && literalSatisfies(actual.value, expected)
        ) {
            return null;
        }
        if (actual.kind === 'union' || actual.kind === 'oneOf') {
            for (const variant of actual.variants) {
                const mismatch = typeMismatch(variant, expected);
                if (mismatch !== null) return mismatch;
            }
            return null;
        }
        if (
            actual.kind === 'array'
            && expected.base.kind === 'array'
            && Object.keys(expected.assertions).length === 1
            && typeof expected.assertions.minItems === 'number'
        ) {
            return typeMismatch(actual, expected.base);
        }
        if (arrayLengthAssertionsAreProven(actual, expected)) {
            return typeMismatch(
                actual.kind === 'constrained' ? actual.base : actual,
                expected.base,
            );
        }
        if (constrainedAssertionsAreProven(actual, expected)) {
            return typeMismatch(actual, expected.base);
        }
        if (actual.kind === 'constrained' && actual.assertionKey === expected.assertionKey) {
            return typeMismatch(actual.base, expected.base);
        }
        const actualArray = requireArrayType(actual);
        return {
            path: [],
            reason: 'compatibility with constrained consumer schema cannot be proven '
                + `(producer=${actual.kind === 'constrained' ? actual.assertionKey : actual.kind}, `
                + `producerMinItems=${actualArray?.minItems ?? 'unknown'}, `
                + `producerMaxItems=${arrayMaximum(actual) ?? 'unknown'}, `
                + `consumer=${expected.assertionKey})`,
        };
    }
    if (actual.kind === 'union' || actual.kind === 'oneOf') {
        for (const variant of actual.variants) {
            const mismatch = typeMismatch(variant, expected);
            if (mismatch !== null) return mismatch;
        }
        return null;
    }
    if (expected.kind === 'oneOf') {
        const variantMismatches = expected.variants.map((variant) =>
            typeMismatch(actual, variant)
        );
        const accepted = variantMismatches.filter((mismatch) => mismatch === null);
        if (accepted.length === 0) {
            const discriminated = discriminatedVariantMismatch(
                actual,
                expected.variants,
            );
            if (discriminated !== null) return discriminated;
            const closest = variantMismatches
                .filter((mismatch): mismatch is TypeMismatch => mismatch !== null)
                .sort((left, right) => right.path.length - left.path.length)[0];
            if (closest.path.length > 0) return closest;
        }
        return accepted.length === 1
            ? null
            : {
                path: [],
                reason: accepted.length === 0
                    ? `${describeType(actual)} is not accepted by any consumer oneOf variant`
                    : `${describeType(actual)} is accepted by ${accepted.length} consumer `
                        + 'oneOf variants',
            };
    }
    if (expected.kind === 'union') {
        const mismatches = expected.variants.map((variant) =>
            typeMismatch(actual, variant)
        );
        if (mismatches.some((mismatch) => mismatch === null)) return null;
        const closest = mismatches
            .filter((mismatch): mismatch is TypeMismatch => mismatch !== null)
            .sort((left, right) => right.path.length - left.path.length)[0];
        return closest;
    }
    if (actual.kind === 'constrained') return typeMismatch(actual.base, expected);
    if (expected.kind === 'literal') {
        return actual.kind === 'literal' && Object.is(actual.value, expected.value)
            ? null
            : {
                path: [],
                reason: `${describeType(actual)} is not accepted by enum/const ${describeType(expected)}`,
            };
    }
    if (actual.kind === 'literal') {
        return literalSatisfies(actual.value, expected)
            ? null
            : {path: [], reason: `${describeType(actual)} has incompatible type for ${describeType(expected)}`};
    }
    if (expected.kind === 'null') {
        return actual.kind === 'null' ? null : incompatible(actual, expected);
    }
    if (actual.kind === 'null') return {path: [], reason: 'may be null'};
    if (expected.kind === 'string') return actual.kind === 'string' ? null : incompatible(actual, expected);
    if (expected.kind === 'boolean') return actual.kind === 'boolean' ? null : incompatible(actual, expected);
    if (expected.kind === 'number') {
        return actual.kind === 'number' || actual.kind === 'integer'
            ? null
            : incompatible(actual, expected);
    }
    if (expected.kind === 'integer') return actual.kind === 'integer' ? null : incompatible(actual, expected);
    if (expected.kind === 'array') {
        if (actual.kind !== 'array') return incompatible(actual, expected);
        if (actual.minItems < expected.minItems) {
            return {
                path: [],
                reason: `array may contain fewer than ${expected.minItems} item(s)`,
            };
        }
        const nested = typeMismatch(actual.items, expected.items);
        return nested === null ? null : {path: ['[]', ...nested.path], reason: nested.reason};
    }
    if (expected.kind === 'object') {
        if (actual.kind !== 'object') return incompatible(actual, expected);
        return objectMismatch(actual, expected);
    }
    return incompatible(actual, expected);
}

function discriminatedVariantMismatch(
    actual: StaticType,
    expectedVariants: readonly StaticType[],
): TypeMismatch | null {
    const actualObject = unwrapConstrainedStaticType(actual);
    if (actualObject.kind !== 'object') return null;
    for (const [name, property] of actualObject.properties) {
        if (!property.required || property.type.kind !== 'literal') continue;
        const actualValue = property.type.value;
        const matching = expectedVariants.filter((variant) => {
            const expectedObject = unwrapConstrainedStaticType(variant);
            if (expectedObject.kind !== 'object') return false;
            const expected = expectedObject.properties.get(name);
            return expected?.required === true
                && expected.type.kind === 'literal'
                && Object.is(expected.type.value, actualValue);
        });
        if (matching.length !== 1) continue;
        return typeMismatch(actual, matching[0]);
    }
    return null;
}

function unwrapConstrainedStaticType(type: StaticType): StaticType {
    return type.kind === 'constrained' ? unwrapConstrainedStaticType(type.base) : type;
}

function withoutRuntimeSchemaRefinements(type: StaticType): StaticType {
    if (type.kind === 'constrained') {
        return withoutRuntimeSchemaRefinements(type.base);
    }
    if (type.kind === 'array') {
        return {
            ...type,
            items: withoutRuntimeSchemaRefinements(type.items),
        };
    }
    if (type.kind === 'object') {
        return {
            ...type,
            properties: new Map([...type.properties].map(([name, property]) => [
                name,
                {
                    ...property,
                    type: withoutRuntimeSchemaRefinements(property.type),
                },
            ])),
            additional: type.additional === null
                ? null
                : withoutRuntimeSchemaRefinements(type.additional),
        };
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return {
            ...type,
            variants: type.variants.map(withoutRuntimeSchemaRefinements),
        };
    }
    return type;
}

function staticTypeIdentity(type: StaticType): string {
    return stableJson(staticTypeIdentityValue(type));
}

function staticTypeIdentityValue(type: StaticType): WorkflowValue {
    if (type.kind === 'object') {
        return {
            kind: type.kind,
            properties: [...type.properties.entries()]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([name, property]) => ({
                    name,
                    required: property.required,
                    defaulted: property.defaulted,
                    type: staticTypeIdentityValue(property.type),
                })),
            additional: type.additional === null
                ? null
                : staticTypeIdentityValue(type.additional),
        };
    }
    if (type.kind === 'array') {
        return {
            kind: type.kind,
            minItems: type.minItems,
            items: staticTypeIdentityValue(type.items),
        };
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return {
            kind: type.kind,
            variants: type.variants.map(staticTypeIdentityValue),
        };
    }
    if (type.kind === 'constrained') {
        return {
            kind: type.kind,
            assertionKey: type.assertionKey,
            assertions: type.assertions as WorkflowValue,
            base: staticTypeIdentityValue(type.base),
        };
    }
    if (type.kind === 'unknown') return {kind: type.kind, reason: type.reason};
    if (type.kind === 'literal') return {kind: type.kind, value: type.value};
    return {kind: type.kind};
}

function objectMismatch(
    actual: Extract<StaticType, {readonly kind: 'object'}>,
    expected: Extract<StaticType, {readonly kind: 'object'}>,
): TypeMismatch | null {
    for (const [name, expectedProperty] of expected.properties) {
        const actualProperty = actual.properties.get(name);
        if (actualProperty === undefined) {
            if (expectedProperty.required && !expectedProperty.defaulted) {
                return {path: [name], reason: 'cannot exist but is required by the consumer'};
            }
            if (actual.additional !== null) {
                const nested = typeMismatch(actual.additional, expectedProperty.type);
                if (nested !== null) {
                    return {
                        path: [name, ...nested.path],
                        reason: `may be supplied by unknown producer fields: ${nested.reason}`,
                    };
                }
            }
            continue;
        }
        if (expectedProperty.required
            && !expectedProperty.defaulted
            && !actualProperty.required) {
            return {path: [name], reason: 'may be missing but is required by the consumer'};
        }
        const nested = typeMismatch(actualProperty.type, expectedProperty.type);
        if (nested !== null) return {path: [name, ...nested.path], reason: nested.reason};
    }

    if (expected.additional !== null) {
        for (const [name, actualProperty] of actual.properties) {
            if (expected.properties.has(name)) continue;
            const nested = typeMismatch(actualProperty.type, expected.additional);
            if (nested !== null) return {path: [name, ...nested.path], reason: nested.reason};
        }
        if (actual.additional !== null) {
            const nested = typeMismatch(actual.additional, expected.additional);
            if (nested !== null) return {path: ['*', ...nested.path], reason: nested.reason};
        }
    }
    return null;
}

function incompatible(actual: StaticType, expected: StaticType): TypeMismatch {
    return {
        path: [],
        reason: `${describeType(actual)} is incompatible with ${describeType(expected)}`,
    };
}

class ContractTypeResolver {
    private readonly cache = new Map<string, StaticType>();
    private readonly equivalentInlineTypes = new Map<string, StaticType>();

    public constructor(
        private readonly schemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
        private readonly contractPackages: ReadonlyMap<string, string>,
        private readonly packageDependencies: ReadonlyMap<string, readonly string[]>,
    ) {}

    public validateAll(): void {
        const schemas = Object.fromEntries(this.schemas);
        const compilationRegistry = createWorkflowContractSchemaCompilationRegistry(schemas);
        for (const [contractId, schema] of this.schemas) {
            const parsedId = ContractIdSchema.safeParse(contractId);
            if (!parsedId.success) {
                throw new WorkflowContractSchemaError(
                    contractId,
                    '$.$id',
                    parsedId.error.issues[0]?.message ?? 'invalid contract identifier',
                );
            }
            if (schema.$id !== contractId) {
                throw new WorkflowContractSchemaError(
                    contractId,
                    '$.$id',
                    'must exactly match the discovered contract identifier',
                );
            }
            if (
                schema.$schema !== undefined
                && schema.$schema !== 'https://json-schema.org/draft/2020-12/schema'
            ) {
                throw new WorkflowContractSchemaError(
                    contractId,
                    '$.$schema',
                    'when present, must be "https://json-schema.org/draft/2020-12/schema"',
                );
            }
            this.validateSchemaNode(contractId, schema, schema, '$', new Set(), true);
            try {
                compilationRegistry.assertContractValid(contractId);
            } catch (error) {
                throw new WorkflowContractSchemaError(
                    contractId,
                    '$',
                    `does not compile as Draft 2020-12: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                );
            }
        }
        for (const contractId of this.schemas.keys()) this.contract(contractId);
    }

    public contract(contractId: string): StaticType {
        const cached = this.cache.get(contractId);
        if (cached !== undefined) return cached;
        const schema = this.schemas.get(contractId);
        if (schema === undefined) return UNKNOWN_TYPE(`contract "${contractId}" is missing`);
        const equivalenceKey = inlineContractEquivalenceKey(contractId, schema);
        if (equivalenceKey !== null) {
            const equivalent = this.equivalentInlineTypes.get(equivalenceKey);
            if (equivalent !== undefined) {
                this.cache.set(contractId, equivalent);
                return equivalent;
            }
        }
        const type = this.schemaType(schema, contractId, schema, new Set());
        this.cache.set(contractId, type);
        if (equivalenceKey !== null) {
            this.equivalentInlineTypes.set(equivalenceKey, type);
        }
        return type;
    }

    private validateSchemaNode(
        contractId: string,
        rootSchema: JsonSchema,
        schema: JsonSchema,
        fieldPath: string,
        visitedReferences: ReadonlySet<string>,
        resourceRoot: boolean,
    ): void {
        if (typeof schema === 'boolean') return;
        validateSchemaKeywordShapes(contractId, schema, fieldPath, resourceRoot);
        for (const key of ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']) {
            const entries = schema[key];
            if (!isRecord(entries)) continue;
            for (const [name, nested] of Object.entries(entries)) {
                if (!isJsonSchema(nested)) continue;
                this.validateSchemaNode(
                    contractId,
                    rootSchema,
                    nested,
                    propertyPath(propertyPath(fieldPath, key), name),
                    visitedReferences,
                    false,
                );
            }
        }
        for (const key of [
            'additionalProperties',
            'contains',
            'else',
            'if',
            'items',
            'not',
            'propertyNames',
            'then',
            'unevaluatedItems',
            'unevaluatedProperties',
        ]) {
            const nested = schema[key];
            if (!isJsonSchema(nested)) continue;
            this.validateSchemaNode(
                contractId,
                rootSchema,
                nested,
                propertyPath(fieldPath, key),
                visitedReferences,
                false,
            );
        }
        for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
            const members = schema[key];
            if (!Array.isArray(members)) continue;
            members.forEach((member, index) => {
                if (!isJsonSchema(member)) return;
                this.validateSchemaNode(
                    contractId,
                    rootSchema,
                    member,
                    `${propertyPath(fieldPath, key)}[${index}]`,
                    visitedReferences,
                    false,
                );
            });
        }
        if (typeof schema.$ref !== 'string') return;
        const resolved = this.resolveReference(contractId, rootSchema, schema.$ref);
        const referenceKey = `${resolved.rootId}${resolved.fragment}`;
        if (visitedReferences.has(referenceKey)) return;
        const sourcePackage = this.contractPackages.get(contractId);
        const targetPackage = this.contractPackages.get(resolved.rootId);
        if (sourcePackage !== undefined
            && targetPackage !== undefined
            && sourcePackage !== targetPackage
            && !(this.packageDependencies.get(sourcePackage) ?? []).includes(targetPackage)) {
            throw new WorkflowContractSchemaError(
                contractId,
                propertyPath(fieldPath, '$ref'),
                `references contract "${resolved.rootId}" from undeclared dependency `
                + `"${targetPackage}"`,
            );
        }
        this.validateSchemaNode(
            resolved.rootId,
            resolved.rootSchema,
            resolved.schema,
            `${fieldPath}.$ref(${schema.$ref})`,
            new Set([...visitedReferences, referenceKey]),
            resolved.rootId !== contractId,
        );
    }

    private schemaType(
        schema: JsonSchema,
        rootId: string,
        rootSchema: JsonSchema,
        activeReferences: ReadonlySet<string>,
    ): StaticType {
        if (schema === true) return UNKNOWN_TYPE('schema accepts arbitrary values');
        if (schema === false) return NEVER_TYPE;
        let type = this.baseType(schema, rootId, rootSchema, activeReferences);
        if (typeof schema.$ref === 'string') {
            const resolved = this.resolveReference(rootId, rootSchema, schema.$ref);
            const referenceKey = `${resolved.rootId}${resolved.fragment}`;
            const referenced = activeReferences.has(referenceKey)
                ? UNKNOWN_TYPE(`recursive schema reference "${referenceKey}"`)
                : this.schemaType(
                    resolved.schema,
                    resolved.rootId,
                    resolved.rootSchema,
                    new Set([...activeReferences, referenceKey]),
                );
            type = intersectTypes(type, referenced);
        }
        if (Array.isArray(schema.allOf)) {
            for (const member of schema.allOf) {
                if (!isJsonSchema(member)) continue;
                type = intersectTypes(
                    type,
                    this.schemaType(member, rootId, rootSchema, activeReferences),
                );
            }
        }
        if (Array.isArray(schema.anyOf)) {
            const union = unionType(schema.anyOf
                .filter(isJsonSchema)
                .map((member) => this.schemaType(
                    member,
                    rootId,
                    rootSchema,
                    activeReferences,
                )));
            type = intersectTypes(type, union);
        }
        if (Array.isArray(schema.oneOf)) {
            const exclusive = oneOfType(schema.oneOf
                .filter(isJsonSchema)
                .map((member) => this.schemaType(
                    member,
                    rootId,
                    rootSchema,
                    activeReferences,
                )));
            type = intersectTypes(type, exclusive);
        }
        const assertions = Object.keys(schema)
            .filter((key) => !NON_ASSERTION_SCHEMA_KEYS.has(key))
            .sort();
        if (assertions.length > 0) {
            const assertionSchema = Object.fromEntries(
                assertions.map((key) => [key, schema[key]]),
            );
            type = {
                kind: 'constrained',
                base: type,
                assertions: assertionSchema,
                assertionKey: stableJson(assertionSchema),
            };
        }
        return type;
    }

    private baseType(
        schema: Readonly<Record<string, unknown>>,
        rootId: string,
        rootSchema: JsonSchema,
        activeReferences: ReadonlySet<string>,
    ): StaticType {
        if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
            return literalType(schema.const);
        }
        if (Array.isArray(schema.enum) && schema.enum.length > 0) {
            return unionType(schema.enum.map(literalType));
        }
        const names = Array.isArray(schema.type)
            ? schema.type.filter((value): value is string => typeof value === 'string')
            : typeof schema.type === 'string'
                ? [schema.type]
                : [];
        if (names.length > 1) {
            return unionType(names.map((name) =>
                this.namedType(name, schema, rootId, rootSchema, activeReferences)
            ));
        }
        if (names.length === 1) {
            return this.namedType(
                names[0] ?? '',
                schema,
                rootId,
                rootSchema,
                activeReferences,
            );
        }
        if (isRecord(schema.properties) || schema.additionalProperties !== undefined) {
            return this.objectType(schema, rootId, rootSchema, activeReferences);
        }
        if (schema.items !== undefined || Array.isArray(schema.prefixItems)) {
            return this.arrayType(schema, rootId, rootSchema, activeReferences);
        }
        return UNKNOWN_TYPE('schema does not declare a statically supported type');
    }

    private namedType(
        name: string,
        schema: Readonly<Record<string, unknown>>,
        rootId: string,
        rootSchema: JsonSchema,
        activeReferences: ReadonlySet<string>,
    ): StaticType {
        if (name === 'null') return NULL_TYPE;
        if (name === 'boolean') return BOOLEAN_TYPE;
        if (name === 'integer') return INTEGER_TYPE;
        if (name === 'number') return NUMBER_TYPE;
        if (name === 'String' || name === 'string') return STRING_TYPE;
        if (name === 'array') {
            return this.arrayType(schema, rootId, rootSchema, activeReferences);
        }
        if (name === 'object') {
            return this.objectType(schema, rootId, rootSchema, activeReferences);
        }
        return UNKNOWN_TYPE(`unsupported JSON Schema type "${name}"`);
    }

    private objectType(
        schema: Readonly<Record<string, unknown>>,
        rootId: string,
        rootSchema: JsonSchema,
        activeReferences: ReadonlySet<string>,
    ): StaticType {
        const properties: Record<string, StaticProperty> = {};
        const required = new Set(Array.isArray(schema.required)
            ? schema.required.filter((value): value is string => typeof value === 'string')
            : []);
        if (isRecord(schema.properties)) {
            for (const [name, propertySchema] of Object.entries(schema.properties)) {
                if (!isJsonSchema(propertySchema)) continue;
                const defaulted = schemaHasDefault(propertySchema, rootId, rootSchema, this);
                properties[name] = {
                    type: this.schemaType(
                        propertySchema,
                        rootId,
                        rootSchema,
                        activeReferences,
                    ),
                    required: required.has(name) || defaulted,
                    defaulted,
                };
            }
        }
        let additional: StaticType | null = UNKNOWN_TYPE('additional properties are unconstrained');
        if (schema.additionalProperties === false) additional = null;
        else if (isJsonSchema(schema.additionalProperties)) {
            additional = this.schemaType(
                schema.additionalProperties,
                rootId,
                rootSchema,
                activeReferences,
            );
        }
        return objectType(properties, additional);
    }

    private arrayType(
        schema: Readonly<Record<string, unknown>>,
        rootId: string,
        rootSchema: JsonSchema,
        activeReferences: ReadonlySet<string>,
    ): StaticType {
        const minItems = typeof schema.minItems === 'number'
            && Number.isInteger(schema.minItems)
            && schema.minItems >= 0
            ? schema.minItems
            : 0;
        if (isJsonSchema(schema.items)) {
            return arrayType(this.schemaType(
                schema.items,
                rootId,
                rootSchema,
                activeReferences,
            ), minItems);
        }
        if (Array.isArray(schema.prefixItems)) {
            return arrayType(unionType(schema.prefixItems
                .filter(isJsonSchema)
                .map((item) => this.schemaType(
                    item,
                    rootId,
                    rootSchema,
                    activeReferences,
                ))), minItems);
        }
        return arrayType(UNKNOWN_TYPE('array items are unconstrained'), minItems);
    }

    private resolveReference(
        currentRootId: string,
        currentRootSchema: JsonSchema,
        reference: string,
    ): {
        readonly rootId: string;
        readonly rootSchema: JsonSchema;
        readonly fragment: string;
        readonly schema: JsonSchema;
    } {
        const hashIndex = reference.indexOf('#');
        const referenceId = hashIndex < 0 ? reference : reference.slice(0, hashIndex);
        const fragment = hashIndex < 0 ? '' : reference.slice(hashIndex);
        const rootId = referenceId.length === 0 ? currentRootId : referenceId;
        const rootSchema = referenceId.length === 0
            ? currentRootSchema
            : this.schemas.get(referenceId);
        if (rootSchema === undefined) {
            throw new WorkflowContractSchemaError(
                currentRootId,
                '$.$ref',
                `references missing contract "${rootId}"`,
            );
        }
        const schema = resolveJsonPointer(rootSchema, fragment);
        if (schema === undefined) {
            throw new WorkflowContractSchemaError(
                currentRootId,
                '$.$ref',
                `reference "${reference}" does not resolve to a schema`,
            );
        }
        return {
            rootId,
            rootSchema,
            fragment,
            schema,
        };
    }

    public resolveForDefault(
        rootId: string,
        rootSchema: JsonSchema,
        reference: string,
    ): {
        readonly rootId: string;
        readonly rootSchema: JsonSchema;
        readonly fragment: string;
        readonly schema: JsonSchema;
    } {
        return this.resolveReference(rootId, rootSchema, reference);
    }
}

function inlineContractEquivalenceKey(
    contractId: string,
    schema: Readonly<Record<string, unknown>>,
): string | null {
    if (!contractId.startsWith(WORKFLOW_INLINE_CONTRACT_ID_PREFIX)) return null;
    return stableJson(Object.fromEntries(
        Object.entries(schema).filter(([key]) => key !== '$id'),
    ));
}

function schemaHasDefault(
    schema: JsonSchema,
    rootId: string,
    rootSchema: JsonSchema,
    resolver: ContractTypeResolver,
    visited: ReadonlySet<string> = new Set(),
): boolean {
    if (!isRecord(schema)) return false;
    if (Object.prototype.hasOwnProperty.call(schema, 'default')) return true;
    if (typeof schema.$ref === 'string') {
        const resolved = resolver.resolveForDefault(rootId, rootSchema, schema.$ref);
        const referenceKey = `${resolved.rootId}${resolved.fragment}`;
        if (!visited.has(referenceKey) && schemaHasDefault(
            resolved.schema,
            resolved.rootId,
            resolved.rootSchema,
            resolver,
            new Set([...visited, referenceKey]),
        )) return true;
    }
    if (Array.isArray(schema.allOf)) {
        return schema.allOf.some((member) =>
            isJsonSchema(member)
            && schemaHasDefault(member, rootId, rootSchema, resolver, visited)
        );
    }
    return false;
}

function validateSchemaKeywordShapes(
    contractId: string,
    schema: Readonly<Record<string, unknown>>,
    fieldPath: string,
    resourceRoot: boolean,
): void {
    const failSchema = (key: string, detail: string): never => {
        throw new WorkflowContractSchemaError(
            contractId,
            propertyPath(fieldPath, key),
            detail,
        );
    };
    if (!resourceRoot && schema.$id !== undefined) {
        failSchema('$id', 'nested schema resources are not supported');
    }
    if (!resourceRoot && schema.$schema !== undefined) {
        failSchema('$schema', 'nested schema dialect declarations are not supported');
    }
    if (schema.$ref !== undefined && (typeof schema.$ref !== 'string' || schema.$ref.length === 0)) {
        failSchema('$ref', 'must be a non-empty string');
    }
    if (schema.$dynamicRef !== undefined || schema.$dynamicAnchor !== undefined) {
        failSchema('$dynamicRef', 'dynamic references are not supported');
    }
    if (schema.$anchor !== undefined) {
        failSchema('$anchor', 'anchors are not supported; use a JSON Pointer fragment');
    }
    if (schema.type !== undefined) {
        const rawType: unknown = schema.type;
        const allowed = new Set([
            'array',
            'boolean',
            'integer',
            'null',
            'number',
            'object',
            'string',
        ]);
        const types: readonly unknown[] | null = typeof rawType === 'string'
            ? [rawType]
            : Array.isArray(rawType)
                ? rawType
                : null;
        if (types === null
            || types.length === 0
            || types.some((value) => typeof value !== 'string' || !allowed.has(value))
            || new Set(types).size !== types.length) {
            failSchema('type', 'must be a supported type name or a unique non-empty array of type names');
        }
    }
    if (schema.enum !== undefined) {
        const rawEnum: unknown = schema.enum;
        if (!isNonEmptyArray(rawEnum)) {
            throw new WorkflowContractSchemaError(
                contractId,
                propertyPath(fieldPath, 'enum'),
                'must be a non-empty array',
            );
        }
        const enumValues: readonly unknown[] = rawEnum;
        const unique = new Set(enumValues.map((value) => {
            try {
                return stableJson(value);
            } catch {
                failSchema('enum', 'must contain only JSON values');
            }
        }));
        if (unique.size !== enumValues.length) failSchema('enum', 'values must be unique');
    }
    if (schema.required !== undefined) {
        if (!isUniqueStringArray(schema.required)) {
            failSchema('required', 'must be a unique array of strings');
        }
    }
    for (const key of [
        '$defs',
        'definitions',
        'dependentSchemas',
        'patternProperties',
        'properties',
    ]) {
        const value = schema[key];
        if (value === undefined) continue;
        if (!isRecord(value) || Object.values(value).some((nested) => !isJsonSchema(nested))) {
            failSchema(key, 'must be an object whose values are JSON Schemas');
        }
    }
    for (const key of [
        'additionalProperties',
        'contains',
        'else',
        'if',
        'items',
        'not',
        'propertyNames',
        'then',
        'unevaluatedItems',
        'unevaluatedProperties',
    ]) {
        const value = schema[key];
        if (value !== undefined && !isJsonSchema(value)) {
            failSchema(key, 'must be a JSON Schema');
        }
    }
    for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
        const value = schema[key];
        if (value === undefined) continue;
        if (!Array.isArray(value)
            || value.length === 0
            || value.some((member) => !isJsonSchema(member))) {
            failSchema(key, 'must be a non-empty array of JSON Schemas');
        }
    }
    if (schema.dependentRequired !== undefined) {
        if (!isRecord(schema.dependentRequired)
            || Object.values(schema.dependentRequired).some((value) => !isUniqueStringArray(value))) {
            failSchema('dependentRequired', 'must map property names to unique arrays of strings');
        }
    }
    for (const key of [
        'maxContains',
        'maxItems',
        'maxLength',
        'maxProperties',
        'minContains',
        'minItems',
        'minLength',
        'minProperties',
    ]) {
        const value = schema[key];
        if (value !== undefined
            && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
            failSchema(key, 'must be a non-negative safe integer');
        }
    }
    for (const key of [
        'exclusiveMaximum',
        'exclusiveMinimum',
        'maximum',
        'minimum',
    ]) {
        const value = schema[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
            failSchema(key, 'must be a finite number');
        }
    }
    if (schema.multipleOf !== undefined
        && (typeof schema.multipleOf !== 'number'
            || !Number.isFinite(schema.multipleOf)
            || schema.multipleOf <= 0)) {
        failSchema('multipleOf', 'must be a positive finite number');
    }
    for (const key of [
        'contentEncoding',
        'contentMediaType',
        'format',
        'pattern',
    ]) {
        const value = schema[key];
        if (value !== undefined && typeof value !== 'string') {
            failSchema(key, 'must be a string');
        }
    }
    if (typeof schema.pattern === 'string') {
        try {
            new RegExp(schema.pattern, 'u');
        } catch {
            failSchema('pattern', 'must be a valid ECMAScript regular expression');
        }
    }
    if (isRecord(schema.patternProperties)) {
        for (const pattern of Object.keys(schema.patternProperties)) {
            let expression: RegExp;
            try {
                expression = new RegExp(pattern, 'u');
            } catch {
                failSchema(
                    'patternProperties',
                    `key "${pattern}" must be a valid ECMAScript regular expression`,
                );
            }
            if (!isRecord(schema.properties)) continue;
            const matchingProperty = Object.keys(schema.properties)
                .find((property) => expression.test(property));
            if (matchingProperty !== undefined) {
                failSchema(
                    'patternProperties',
                    `property "${matchingProperty}" also matches pattern "${pattern}"`,
                );
            }
        }
    }
    const hasIf = schema.if !== undefined;
    const hasThen = schema.then !== undefined;
    const hasElse = schema.else !== undefined;
    if (!hasIf && hasThen) failSchema('then', 'without "if" is ignored');
    if (!hasIf && hasElse) failSchema('else', 'without "if" is ignored');
    if (hasIf && !hasThen && !hasElse) {
        failSchema('if', 'without "then" or "else" is ignored');
    }
    const hasContains = schema.contains !== undefined;
    if (!hasContains && schema.minContains !== undefined) {
        failSchema('minContains', 'without "contains" is ignored');
    }
    if (!hasContains && schema.maxContains !== undefined) {
        failSchema('maxContains', 'without "contains" is ignored');
    }
    if (hasContains) {
        const minContains = typeof schema.minContains === 'number'
            ? schema.minContains
            : 1;
        const maxContains = typeof schema.maxContains === 'number'
            ? schema.maxContains
            : undefined;
        if (minContains === 0 && maxContains === undefined) {
            failSchema(
                'minContains',
                'equal to 0 without "maxContains" makes "contains" ignored',
            );
        }
        if (maxContains !== undefined && minContains > maxContains) {
            failSchema(
                'minContains',
                `must not exceed maxContains (${String(maxContains)})`,
            );
        }
    }
    if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') {
        failSchema('uniqueItems', 'must be a boolean');
    }
    if (
        typeof schema.format === 'string'
        && !SUPPORTED_JSON_SCHEMA_FORMATS.has(schema.format)
    ) {
        failSchema('format', `uses unsupported format "${schema.format}"`);
    }
    for (const key of Object.keys(schema)) {
        if (SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key)) continue;
        failSchema(key, 'is not a supported Draft 2020-12 keyword');
    }
}

function isUniqueStringArray(value: unknown): value is readonly string[] {
    return Array.isArray(value)
        && value.every((entry): entry is string => typeof entry === 'string')
        && new Set(value).size === value.length;
}

function isNonEmptyArray(value: unknown): value is readonly unknown[] {
    return Array.isArray(value) && value.length > 0;
}

function resolveJsonPointer(schema: JsonSchema, fragment: string): JsonSchema | undefined {
    if (fragment === '' || fragment === '#') return schema;
    if (!fragment.startsWith('#/')) return undefined;
    let current: unknown = schema;
    for (const encoded of fragment.slice(2).split('/')) {
        const segment = decodePointerSegment(encoded);
        if (segment === null) return undefined;
        if (Array.isArray(current)) {
            const index = Number(segment);
            if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
            current = current[index];
        } else if (isRecord(current)
            && Object.prototype.hasOwnProperty.call(current, segment)) {
            current = current[segment];
        } else {
            return undefined;
        }
    }
    return isJsonSchema(current) ? current : undefined;
}

function decodePointerSegment(value: string): string | null {
    try {
        return decodeURIComponent(value).replace(/~1/gu, '/').replace(/~0/gu, '~');
    } catch {
        return null;
    }
}

function intersectTypes(left: StaticType, right: StaticType): StaticType {
    if (left.kind === 'unknown') return right;
    if (right.kind === 'unknown') return left;
    if (left.kind === 'never' || right.kind === 'never') return NEVER_TYPE;
    if (left.kind === 'constrained') {
        return {
            ...left,
            base: intersectTypes(left.base, right),
        };
    }
    if (right.kind === 'constrained') {
        return {
            ...right,
            base: intersectTypes(left, right.base),
        };
    }
    if (left.kind === 'union') {
        return unionType(left.variants.map((variant) => intersectTypes(variant, right)));
    }
    if (right.kind === 'union') {
        return unionType(right.variants.map((variant) => intersectTypes(left, variant)));
    }
    if (left.kind === 'oneOf') {
        return oneOfType(left.variants.map((variant) => intersectTypes(variant, right)));
    }
    if (right.kind === 'oneOf') {
        return oneOfType(right.variants.map((variant) => intersectTypes(left, variant)));
    }
    if (left.kind === 'literal') return literalSatisfies(left.value, right) ? left : NEVER_TYPE;
    if (right.kind === 'literal') return literalSatisfies(right.value, left) ? right : NEVER_TYPE;
    if (left.kind === 'integer' && right.kind === 'number') return INTEGER_TYPE;
    if (left.kind === 'number' && right.kind === 'integer') return INTEGER_TYPE;
    if (left.kind === 'array' && right.kind === 'array') {
        return arrayType(
            intersectTypes(left.items, right.items),
            Math.max(left.minItems, right.minItems),
        );
    }
    if (left.kind === 'object' && right.kind === 'object') {
        return intersectObjects(left, right);
    }
    return left.kind === right.kind ? left : NEVER_TYPE;
}

function intersectObjects(
    left: Extract<StaticType, {readonly kind: 'object'}>,
    right: Extract<StaticType, {readonly kind: 'object'}>,
): StaticType {
    const properties: Record<string, StaticProperty> = {};
    for (const name of new Set([...left.properties.keys(), ...right.properties.keys()])) {
        const leftProperty = left.properties.get(name);
        const rightProperty = right.properties.get(name);
        if (leftProperty !== undefined && rightProperty !== undefined) {
            properties[name] = {
                type: intersectTypes(leftProperty.type, rightProperty.type),
                required: leftProperty.required || rightProperty.required,
                defaulted: leftProperty.defaulted || rightProperty.defaulted,
            };
        } else {
            const property = leftProperty ?? rightProperty ?? requiredProperty(NEVER_TYPE);
            const oppositeAdditional = leftProperty === undefined
                ? left.additional
                : right.additional;
            properties[name] = {
                ...property,
                type: oppositeAdditional === null
                    ? NEVER_TYPE
                    : intersectTypes(property.type, oppositeAdditional),
            };
        }
    }
    const additional = left.additional === null || right.additional === null
        ? null
        : intersectTypes(left.additional, right.additional);
    return objectType(properties, additional);
}

function requireObject(
    type: StaticType,
): Extract<StaticType, {readonly kind: 'object'}> | null {
    if (type.kind === 'object') return type;
    if (type.kind === 'constrained') return requireObject(type.base);
    if (type.kind !== 'union' && type.kind !== 'oneOf') return null;
    const variants = type.variants.map(requireObject);
    if (variants.some((variant) => variant === null)) return null;
    const objects = variants.filter((variant): variant is Extract<
        StaticType,
        {readonly kind: 'object'}
    > => variant !== null);
    if (objects.length === 0) return null;
    const names = new Set(objects.flatMap((object) => [...object.properties.keys()]));
    const properties: Record<string, StaticProperty> = {};
    for (const name of names) {
        const candidates = objects.flatMap((object) => {
            const property = object.properties.get(name);
            return property === undefined ? [] : [property];
        });
        properties[name] = {
            type: unionType(candidates.map((candidate) => candidate.type)),
            required: objects.every((object) => object.properties.get(name)?.required === true),
            defaulted: objects.every((object) => object.properties.get(name)?.defaulted === true),
        };
    }
    const additionalCandidates = objects.flatMap((object) =>
        object.additional === null ? [] : [object.additional]
    );
    return objectType(
        properties,
        additionalCandidates.length === 0 ? null : unionType(additionalCandidates),
    );
}

function arrayItems(type: StaticType): StaticType | null {
    if (type.kind === 'array') return type.items;
    if (type.kind === 'constrained') return arrayItems(type.base);
    if (type.kind !== 'union' && type.kind !== 'oneOf') return null;
    const items = type.variants.map(arrayItems);
    return items.some((item) => item === null)
        ? null
        : unionType(items.filter((item): item is StaticType => item !== null));
}

function preserveArrayMaximum(array: StaticType, source: StaticType): StaticType {
    const maxItems = arrayMaximum(source);
    if (maxItems === null) return array;
    return constrainArrayMaximum(array, maxItems);
}

function constrainArrayMaximum(array: StaticType, maxItems: number): StaticType {
    const assertions = {maxItems};
    return {
        kind: 'constrained',
        base: array,
        assertions,
        assertionKey: stableJson(assertions),
    };
}

function mergeShallowStaticObjects(
    left: Extract<StaticType, {readonly kind: 'object'}>,
    right: Extract<StaticType, {readonly kind: 'object'}>,
): Extract<StaticType, {readonly kind: 'object'}> {
    const names = new Set([...left.properties.keys(), ...right.properties.keys()]);
    const properties: Record<string, StaticProperty> = {};
    for (const name of names) {
        const leftProperty = left.properties.get(name);
        const rightProperty = right.properties.get(name);
        if (rightProperty !== undefined) {
            properties[name] = rightProperty;
            continue;
        }
        if (leftProperty === undefined) continue;
        properties[name] = right.additional === null
            ? leftProperty
            : {
                type: unionType([leftProperty.type, right.additional]),
                required: leftProperty.required,
                defaulted: leftProperty.defaulted,
            };
    }
    const additional = left.additional === null
        ? right.additional
        : right.additional === null
            ? left.additional
            : unionType([left.additional, right.additional]);
    return objectType(properties, additional);
}

function arrayMaximum(type: StaticType): number | null {
    if (type.kind === 'constrained') {
        const nested = arrayMaximum(type.base);
        const asserted = nonNegativeInteger(type.assertions.maxItems);
        if (asserted === null) return nested;
        return nested === null ? asserted : Math.min(asserted, nested);
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const maxima = type.variants.map(arrayMaximum);
        if (maxima.some((maximum) => maximum === null)) return null;
        return Math.max(...maxima.filter((maximum): maximum is number =>
            maximum !== null
        ));
    }
    return null;
}

function arrayLengthAssertionsAreProven(
    actual: StaticType,
    expected: Extract<StaticType, {readonly kind: 'constrained'}>,
): boolean {
    const keys = Object.keys(expected.assertions);
    if (
        keys.length === 0
        || keys.some((key) => key !== 'minItems' && key !== 'maxItems')
        || requireArrayType(actual) === null
        || requireArrayType(expected.base) === null
    ) {
        return false;
    }
    const expectedMinimum = expected.assertions.minItems === undefined
        ? null
        : nonNegativeInteger(expected.assertions.minItems);
    const expectedMaximum = expected.assertions.maxItems === undefined
        ? null
        : nonNegativeInteger(expected.assertions.maxItems);
    if (
        (expected.assertions.minItems !== undefined && expectedMinimum === null)
        || (expected.assertions.maxItems !== undefined && expectedMaximum === null)
    ) {
        return false;
    }
    const actualArray = requireArrayType(actual);
    if (actualArray === null) return false;
    if (expectedMinimum !== null && actualArray.minItems < expectedMinimum) {
        return false;
    }
    if (expectedMaximum !== null) {
        const actualMaximum = arrayMaximum(actual);
        if (actualMaximum === null || actualMaximum > expectedMaximum) return false;
    }
    return true;
}

function constrainedAssertionsAreProven(
    actual: StaticType,
    expected: Extract<StaticType, {readonly kind: 'constrained'}>,
): boolean {
    if (actual.kind !== 'constrained') return false;
    const actualAssertions = collectConstrainedAssertions(actual);
    return Object.entries(expected.assertions).every(([key, value]) => {
        const candidates = actualAssertions
            .map((assertions) => assertions[key])
            .filter((candidate) => candidate !== undefined);
        if (candidates.some((candidate) => stableJson(candidate) === stableJson(value))) {
            return true;
        }
        if (
            key === 'pattern'
            && typeof value === 'string'
            && candidates.some((candidate) =>
                typeof candidate === 'string'
                && knownStringPatternSubset(candidate, value)
            )
        ) {
            return true;
        }
        if (
            key === 'format'
            && value === 'uuid'
            && actualAssertions.some(({pattern}) =>
                pattern === UUID_V4_ASSERTIONS.pattern
            )
        ) {
            return true;
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) return false;
        const numericCandidates = candidates.filter((candidate): candidate is number =>
            typeof candidate === 'number' && Number.isFinite(candidate)
        );
        if (key === 'minLength' && actualPatternRejectsEmpty(actualAssertions)) {
            numericCandidates.push(1);
        }
        if (key === 'maxLength') {
            const patternMaximum = actualPatternMaximumLength(actualAssertions);
            if (patternMaximum !== null) numericCandidates.push(patternMaximum);
        }
        if (isMinimumAssertion(key)) {
            return numericCandidates.some((candidate) => candidate >= value);
        }
        if (isMaximumAssertion(key)) {
            return numericCandidates.some((candidate) => candidate <= value);
        }
        return false;
    });
}

function actualPatternMaximumLength(
    assertions: readonly Readonly<Record<string, unknown>>[],
): number | null {
    const knownMaximums = new Map<string, number>([
        [UUID_V4_ASSERTIONS.pattern, 36],
        [SHA256_DIGEST_ASSERTIONS.pattern, 71],
        ['^sha256:[a-f0-9]{64}$', 71],
        ['^(?:[0-9a-f]{40}|[0-9a-f]{64})$', 64],
    ]);
    const maximums = assertions.flatMap(({pattern}) =>
        typeof pattern === 'string' && knownMaximums.has(pattern)
            ? [knownMaximums.get(pattern) ?? 0]
            : []
    );
    return maximums.length === 0 ? null : Math.min(...maximums);
}

function actualPatternRejectsEmpty(
    assertions: readonly Readonly<Record<string, unknown>>[],
): boolean {
    return assertions.some(({pattern}) => {
        if (typeof pattern !== 'string') return false;
        try {
            return !new RegExp(pattern, 'u').test('');
        } catch {
            return false;
        }
    });
}

function knownStringPatternSubset(actual: string, expected: string): boolean {
    if (actual.split('\\/').join('/') === expected.split('\\/').join('/')) {
        return true;
    }
    const digestPatterns = new Set([
        '^sha256:[0-9a-f]{64}$',
        '^sha256:[a-f0-9]{64}$',
    ]);
    if (digestPatterns.has(actual) && digestPatterns.has(expected)) return true;
    if (
        actual === UUID_V4_ASSERTIONS.pattern
        && expected === '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-'
            + '[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|'
            + '00000000-0000-0000-0000-000000000000|'
            + 'ffffffff-ffff-ffff-ffff-ffffffffffff)$'
    ) {
        return true;
    }
    return actual === WORKFLOW_TOOL_ID_ASSERTIONS.pattern
        && (
            expected === SEMANTIC_IDENTIFIER_ASSERTIONS.pattern
            || expected === WORKFLOW_LITERAL_NAME_ASSERTIONS.pattern
        );
}

function collectConstrainedAssertions(
    type: Extract<StaticType, {readonly kind: 'constrained'}>,
): readonly Readonly<Record<string, unknown>>[] {
    const nested = type.base.kind === 'constrained'
        ? collectConstrainedAssertions(type.base)
        : [];
    return [type.assertions, ...nested];
}

function isMinimumAssertion(key: string): boolean {
    return key === 'minimum'
        || key === 'exclusiveMinimum'
        || key === 'minLength'
        || key === 'minProperties'
        || key === 'minContains';
}

function isMaximumAssertion(key: string): boolean {
    return key === 'maximum'
        || key === 'exclusiveMaximum'
        || key === 'maxLength'
        || key === 'maxProperties'
        || key === 'maxContains';
}

function nonNegativeInteger(value: unknown): number | null {
    return typeof value === 'number'
        && Number.isInteger(value)
        && value >= 0
        ? value
        : null;
}

function requireArrayType(
    type: StaticType,
): Extract<StaticType, {readonly kind: 'array'}> | null {
    if (type.kind === 'array') return type;
    if (type.kind === 'constrained') return requireArrayType(type.base);
    if (type.kind !== 'union' && type.kind !== 'oneOf') return null;
    const variants = type.variants.map(requireArrayType);
    if (variants.some((variant) => variant === null)) return null;
    const arrays = variants.filter((variant): variant is Extract<
        StaticType,
        {readonly kind: 'array'}
    > => variant !== null);
    if (arrays.length === 0) return null;
    return {
        kind: 'array',
        items: unionType(arrays.map((array) => array.items)),
        minItems: Math.min(...arrays.map((array) => array.minItems)),
    };
}

function staticProperty(
    type: StaticType,
    segment: string | number,
): StaticProperty | null {
    if (type.kind === 'constrained') return staticProperty(type.base, segment);
    if (segment === 'length' && isString(type)) {
        return requiredProperty(INTEGER_TYPE);
    }
    if (type.kind === 'unknown') {
        return {type, required: false, defaulted: false};
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const properties = type.variants.map((variant) => staticProperty(variant, segment));
        const available = properties.filter((property): property is StaticProperty =>
            property !== null
        );
        if (available.length === 0) return null;
        return {
            type: unionType(available.map((property) => property.type)),
            required: properties.every((property) => property?.required === true),
            defaulted: properties.every((property) => property?.defaulted === true),
        };
    }
    if (type.kind === 'array') {
        if (segment === 'length') return requiredProperty(INTEGER_TYPE);
        if (typeof segment === 'number') {
            return {
                type: type.items,
                required: Number.isInteger(segment)
                    && segment >= 0
                    && segment < type.minItems,
                defaulted: false,
            };
        }
        return null;
    }
    if (type.kind !== 'object' || typeof segment !== 'string') return null;
    return type.properties.get(segment)
        ?? (type.additional === null
            ? null
            : {type: type.additional, required: false, defaulted: false});
}

function literalType(value: unknown): StaticType {
    if (value === null) return NULL_TYPE;
    if (typeof value === 'bigint') {
        const numeric = Number(value);
        return Number.isSafeInteger(numeric)
            ? {kind: 'literal', value: numeric}
            : UNKNOWN_TYPE('integer literal exceeds the safe JSON number range');
    }
    if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
        return {kind: 'literal', value};
    }
    if (Array.isArray(value)) {
        return arrayType(unionType(value.map(literalType)), value.length);
    }
    if (isRecord(value)) {
        return objectType(Object.fromEntries(
            Object.entries(value).map(([name, nested]) => [
                name,
                requiredProperty(literalType(nested)),
            ]),
        ), null);
    }
    return UNKNOWN_TYPE(`unsupported literal value of type ${typeof value}`);
}

function literalSatisfies(
    value: null | boolean | number | string,
    expected: StaticType,
): boolean {
    if (expected.kind === 'unknown') return true;
    if (expected.kind === 'constrained') {
        if (!literalSatisfies(value, expected.base)) return false;
        try {
            return compileWorkflowJsonSchema(expected.assertions, {
                applyDefaults: false,
                projectAdditionalProperties: false,
            }).safeParse(value).success;
        } catch {
            return false;
        }
    }
    if (expected.kind === 'oneOf') {
        return expected.variants.filter((variant) =>
            literalSatisfies(value, variant)
        ).length === 1;
    }
    if (expected.kind === 'union') {
        return expected.variants.some((variant) => literalSatisfies(value, variant));
    }
    if (expected.kind === 'literal') return Object.is(value, expected.value);
    if (expected.kind === 'null') return value === null;
    if (expected.kind === 'string') return typeof value === 'string';
    if (expected.kind === 'boolean') return typeof value === 'boolean';
    if (expected.kind === 'integer') return typeof value === 'number' && Number.isInteger(value);
    if (expected.kind === 'number') return typeof value === 'number' && Number.isFinite(value);
    return false;
}

function unionType(types: readonly StaticType[]): StaticType {
    const flattened = types.flatMap((type) => type.kind === 'union' ? type.variants : [type]);
    const useful = flattened.filter((type) => type.kind !== 'never');
    if (useful.length === 0) return NEVER_TYPE;
    const unique = new Map(useful.map((type) => [staticTypeKey(type), type]));
    const variants = [...unique.values()];
    return variants.length === 1
        ? variants[0] ?? NEVER_TYPE
        : {kind: 'union', variants};
}

function oneOfType(types: readonly StaticType[]): StaticType {
    const useful = types.filter((type) => type.kind !== 'never');
    if (useful.length === 0) return NEVER_TYPE;
    return useful.length === 1
        ? useful[0] ?? NEVER_TYPE
        : {kind: 'oneOf', variants: useful};
}

function staticTypeKey(type: StaticType): string {
    if (type.kind === 'unknown') return `unknown:${type.reason}`;
    if (type.kind === 'literal') return `literal:${stableJson(type.value)}`;
    if (type.kind === 'array') {
        return `array:min=${type.minItems}:${staticTypeKey(type.items)}`;
    }
    if (type.kind === 'constrained') {
        return `constrained:${type.assertionKey}:${staticTypeKey(type.base)}`;
    }
    if (type.kind === 'union') {
        return `union:${type.variants.map(staticTypeKey).sort().join('|')}`;
    }
    if (type.kind === 'oneOf') {
        return `oneOf:${type.variants.map(staticTypeKey).join('|')}`;
    }
    if (type.kind === 'object') {
        const properties = [...type.properties.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, property]) =>
                `${name}:${property.required ? 'required' : 'optional'}:`
                + `${property.defaulted ? 'default' : 'plain'}:`
                + staticTypeKey(property.type)
            )
            .join(',');
        return `object:${properties}:additional=`
            + (type.additional === null ? 'closed' : staticTypeKey(type.additional));
    }
    return type.kind;
}

function objectType(
    properties: Readonly<Record<string, StaticProperty>>,
    additional: StaticType | null,
): Extract<StaticType, {readonly kind: 'object'}> {
    return {kind: 'object', properties: new Map(Object.entries(properties)), additional};
}

function arrayType(items: StaticType, minItems = 0): StaticType {
    return {kind: 'array', items, minItems};
}

function requiredProperty(type: StaticType): StaticProperty {
    return {type, required: true, defaulted: false};
}

function inferred(type: StaticType): InferredValue {
    return {
        type,
        present: true,
        producer: null,
        propertyProducers: new Map(),
    };
}

function isScalar(type: StaticType): boolean {
    if (type.kind === 'constrained') return isScalar(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isScalar);
    }
    return ['null', 'literal', 'boolean', 'integer', 'number', 'string'].includes(type.kind);
}

function isIdentifierScalar(type: StaticType): boolean {
    if (type.kind === 'constrained') return isIdentifierScalar(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isIdentifierScalar);
    }
    if (type.kind === 'literal') return type.value !== null;
    return ['boolean', 'integer', 'number', 'string'].includes(type.kind);
}

function isNumber(type: StaticType): boolean {
    if (type.kind === 'constrained') return isNumber(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isNumber);
    }
    if (type.kind === 'literal') return typeof type.value === 'number';
    return type.kind === 'integer' || type.kind === 'number';
}

function isInteger(type: StaticType): boolean {
    if (type.kind === 'constrained') return isInteger(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isInteger);
    }
    if (type.kind === 'literal') {
        return typeof type.value === 'number' && Number.isInteger(type.value);
    }
    return type.kind === 'integer';
}

function numericMinimum(type: StaticType): number | null {
    if (type.kind === 'literal') {
        return typeof type.value === 'number' ? type.value : null;
    }
    if (type.kind === 'constrained') {
        const minimum = type.assertions.minimum;
        return typeof minimum === 'number' ? minimum : numericMinimum(type.base);
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const minima = type.variants.map(numericMinimum);
        return minima.some((minimum) => minimum === null)
            ? null
            : Math.min(...minima.filter((minimum): minimum is number => minimum !== null));
    }
    return null;
}

function numericMaximum(type: StaticType): number | null {
    if (type.kind === 'literal') {
        return typeof type.value === 'number' ? type.value : null;
    }
    if (type.kind === 'constrained') {
        const maximum = type.assertions.maximum;
        return typeof maximum === 'number' ? maximum : numericMaximum(type.base);
    }
    if (type.kind === 'union' || type.kind === 'oneOf') {
        const maxima = type.variants.map(numericMaximum);
        return maxima.some((maximum) => maximum === null)
            ? null
            : Math.max(...maxima.filter((maximum): maximum is number => maximum !== null));
    }
    return null;
}

function isBoolean(type: StaticType): boolean {
    if (type.kind === 'constrained') return isBoolean(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isBoolean);
    }
    if (type.kind === 'literal') return typeof type.value === 'boolean';
    return type.kind === 'boolean';
}

function orderedComparable(left: StaticType, right: StaticType): boolean {
    return (isNumber(left) && isNumber(right))
        || (isString(left) && isString(right));
}

function isString(type: StaticType): boolean {
    if (type.kind === 'constrained') return isString(type.base);
    if (type.kind === 'union' || type.kind === 'oneOf') {
        return type.variants.every(isString);
    }
    if (type.kind === 'literal') return typeof type.value === 'string';
    return type.kind === 'string';
}

function describeType(type: StaticType): string {
    if (type.kind === 'unknown') return 'unknown';
    if (type.kind === 'literal') return stableJson(type.value);
    if (type.kind === 'array') {
        return `array<${describeType(type.items)}; minItems=${type.minItems}>`;
    }
    if (type.kind === 'object') return 'object';
    if (type.kind === 'union') return type.variants.map(describeType).join(' | ');
    if (type.kind === 'oneOf') {
        return `oneOf(${type.variants.map(describeType).join(' | ')})`;
    }
    if (type.kind === 'constrained') return `constrained ${describeType(type.base)}`;
    return type.kind;
}

function expressionContext(
    validation: ValidationContext,
    step: string | null,
    fieldPath: string,
): ExpressionContext {
    const context: ExpressionContext = {
        validation,
        step,
        fieldPath,
        item: null,
        indexAvailable: false,
        locals: new Map(),
        presenceNarrowedPaths: new Set(),
        nonNullNarrowedPaths: new Set(),
        literalNarrowedPaths: new Map(),
        excludedLiteralPaths: new Map(),
    };
    const node = step === null ? undefined : validation.nodesById.get(step);
    const when = node?.definition.when;
    return node === undefined || when === undefined || fieldPath === `$.steps[${node.ordinal}].when`
        ? context
        : withGuardNarrowings(context, collectConsequentGuardPaths(parseWorkflowExpression(when)));
}

function expressionProducer(expression: string): string {
    const trimmed = expression.trim();
    return trimmed.startsWith('${') && trimmed.endsWith('}')
        ? trimmed.slice(2, -1).trim()
        : trimmed;
}

function transferFieldPath(
    transfer: {
        readonly with?: WorkflowWith;
    },
    base: string,
): string {
    if (transfer.with !== undefined) return `${base}.with`;
    return `${base}.with`;
}

function consumerPath(base: string, segments: readonly string[]): string {
    return segments.reduce((path, segment) => {
        if (segment === '[]') return `${path}[]`;
        if (segment === '*') return `${path}.*`;
        return propertyPath(path, segment);
    }, base);
}

function appendPath(base: string, segments: readonly string[]): string {
    return consumerPath(base, segments);
}

function propertyPath(base: string, property: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(property)
        ? `${base}.${property}`
        : `${base}[${JSON.stringify(property)}]`;
}

function isJsonSchema(value: unknown): value is JsonSchema {
    return typeof value === 'boolean' || isRecord(value);
}

function fail(input: {
    readonly context: ValidationContext;
    readonly step: string | null;
    readonly producer: string | null;
    readonly consumer: string;
    readonly fieldPath: string;
    readonly reason: string;
}): never {
    const producerStep = input.producer?.match(/^steps\.([^.]+)/u)?.[1] ?? null;
    throw new WorkflowContractCompatibilityError({
        workflow: input.context.workflow.name,
        step: input.step,
        producer: input.producer,
        producerStep,
        consumer: input.consumer,
        fieldPath: input.fieldPath,
        reason: input.reason,
    });
}

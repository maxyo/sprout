import Ajv2020, {
    type ErrorObject,
    type Options,
    type ValidateFunction,
} from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import {ContractIdSchema, isRecord} from './common';

export const JSON_SCHEMA_DRAFT_2020_12 =
    'https://json-schema.org/draft/2020-12/schema';
export const MAX_WORKFLOW_JSON_SCHEMA_ISSUES = 16;
export const MAX_WORKFLOW_JSON_SCHEMA_MESSAGE_LENGTH = 512;
export const MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH = 1_024;
const MAX_WORKFLOW_JSON_SCHEMA_KEYWORD_LENGTH = 128;
const MAX_WORKFLOW_JSON_SCHEMA_PROJECTION_PASSES = 64;
const NORMALIZATION_SCHEMA_ID = 'urn:sprout:workflow-json-schema-normalization-root';

export type WorkflowJsonSchema =
    | boolean
    | Readonly<Record<string, unknown>>;

export type WorkflowJsonSchemaValidationIssue = {
    readonly instancePath: string;
    readonly schemaPath: string;
    readonly keyword: string;
    readonly message: string;
};

export type WorkflowJsonSchemaParseResult =
    | {readonly success: true; readonly data: unknown}
    | {readonly success: false; readonly error: WorkflowJsonSchemaValidationError};

export type WorkflowJsonSchemaCompileOptions = {
    readonly applyDefaults?: boolean;
    readonly projectAdditionalProperties?: boolean;
};

export type WorkflowContractSchemas = Readonly<
    Partial<Record<string, Readonly<Record<string, unknown>>>>
>;

export type WorkflowContractSchemaCompilationRegistry = {
    assertContractValid(rootContractId: string): void;
    assertCompiles(
        rootContractId: string,
        rootSchema?: Readonly<Record<string, unknown>>,
    ): void;
};

export type CompiledWorkflowJsonSchema = {
    safeParse(value: unknown): WorkflowJsonSchemaParseResult;
};

export class WorkflowJsonSchemaCompilationError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowJsonSchemaCompilationError';
    }
}

export class WorkflowJsonSchemaValidationError extends Error {
    public readonly issues: readonly WorkflowJsonSchemaValidationIssue[];
    public readonly issuesTruncated: boolean;

    public constructor(
        issues: readonly WorkflowJsonSchemaValidationIssue[],
        totalIssueCount: number = issues.length,
    ) {
        const boundedIssues = issues
            .slice(0, MAX_WORKFLOW_JSON_SCHEMA_ISSUES)
            .map(boundValidationIssue);
        const issuesTruncated = Math.max(totalIssueCount, issues.length) > boundedIssues.length;
        super(formatWorkflowJsonSchemaValidationIssues(boundedIssues, issuesTruncated));
        this.name = 'WorkflowJsonSchemaValidationError';
        this.issues = boundedIssues;
        this.issuesTruncated = issuesTruncated;
    }
}

export class WorkflowContractBundleError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowContractBundleError';
    }
}

type ValidatorVariant = {
    readonly cache: WeakMap<object, CompiledWorkflowJsonSchema>;
};

const validatorVariants = {
    strict: createValidatorVariant(),
    strictWithoutDefaults: createValidatorVariant(),
    projecting: createValidatorVariant(),
    projectingWithoutDefaults: createValidatorVariant(),
} as const;

export function compileWorkflowJsonSchema(
    schema: WorkflowJsonSchema,
    options: WorkflowJsonSchemaCompileOptions = {},
): CompiledWorkflowJsonSchema {
    const variant = selectValidatorVariant(options);
    const cache = variant.cache;
    if (typeof schema === 'object') {
        const cached = cache.get(schema);
        if (cached !== undefined) return cached;
    }
    let ajv: Ajv2020;
    let validate: ValidateFunction;
    try {
        ajv = createAjv();
        ajv.addSchema(schema, NORMALIZATION_SCHEMA_ID);
        const compiledRoot = ajv.getSchema(NORMALIZATION_SCHEMA_ID);
        if (compiledRoot === undefined) {
            throw new Error('Draft 2020-12 root validator is unavailable after compilation.');
        }
        validate = compiledRoot;
    } catch (error) {
        throw new WorkflowJsonSchemaCompilationError(errorMessage(error), error);
    }
    const normalizationContext = createNormalizationContext(schema, ajv, options);
    const compiled: CompiledWorkflowJsonSchema = {
        safeParse(value: unknown): WorkflowJsonSchemaParseResult {
            const candidate = cloneJsonValue(value);
            const normalized = normalizationContext === null
                ? candidate
                : normalizeWorkflowJsonSchemaValue(
                    {schema, schemaPath: ''},
                    candidate,
                    false,
                    '',
                    normalizationContext,
                ).value;
            const valid = validate(normalized);
            if (valid) return {success: true, data: normalized};
            const errors = validate.errors ?? [];
            const issues = errors
                .slice(0, MAX_WORKFLOW_JSON_SCHEMA_ISSUES)
                .map(toValidationIssue);
            return {
                success: false,
                error: new WorkflowJsonSchemaValidationError(issues, errors.length),
            };
        },
    };
    if (typeof schema === 'object') cache.set(schema, compiled);
    return compiled;
}

export function formatWorkflowJsonSchemaValidationError(
    error: WorkflowJsonSchemaValidationError
        | readonly WorkflowJsonSchemaValidationIssue[],
): string {
    if (error instanceof WorkflowJsonSchemaValidationError) return error.message;
    const boundedIssues = error
        .slice(0, MAX_WORKFLOW_JSON_SCHEMA_ISSUES)
        .map(boundValidationIssue);
    return formatWorkflowJsonSchemaValidationIssues(
        boundedIssues,
        error.length > boundedIssues.length,
    );
}

function formatWorkflowJsonSchemaValidationIssues(
    issues: readonly WorkflowJsonSchemaValidationIssue[],
    issuesTruncated: boolean,
): string {
    const formatted = issues
        .map((issue) => `${formatInstancePath(issue.instancePath)}: ${issue.message}`)
        .join('; ');
    if (!issuesTruncated) return formatted;
    return formatted.length === 0
        ? 'Additional validation issues omitted.'
        : `${formatted}; additional validation issues omitted.`;
}

export function bundleWorkflowContractSchema(
    rootContractId: string,
    contracts: WorkflowContractSchemas,
): Readonly<Record<string, unknown>> {
    const parsedRootId = ContractIdSchema.safeParse(rootContractId);
    if (!parsedRootId.success) {
        throw new WorkflowContractBundleError(
            `Contract identifier "${rootContractId}" is invalid.`,
            parsedRootId.error,
        );
    }
    if (contracts[parsedRootId.data] === undefined) {
        throw new WorkflowContractBundleError(
            `Contract "${rootContractId}" is unavailable for validation.`,
        );
    }
    const contractIds = collectContractClosure(parsedRootId.data, contracts);
    const definitionKeys = new Map(contractIds.map((contractId, index) => [
        contractId,
        `contract_${index}`,
    ]));
    const definitions = Object.fromEntries(contractIds.map((contractId) => {
        const schema = contracts[contractId];
        const definitionKey = definitionKeys.get(contractId);
        if (schema === undefined || definitionKey === undefined) {
            throw new WorkflowContractBundleError(
                `Contract "${contractId}" is missing from the validation closure.`,
            );
        }
        return [
            definitionKey,
            rewriteBundledContractSchema(
                schema,
                contractId,
                contracts,
                definitionKeys,
            ),
        ];
    }));
    const rootDefinitionKey = definitionKeys.get(parsedRootId.data);
    if (rootDefinitionKey === undefined) {
        throw new WorkflowContractBundleError(
            `Contract "${rootContractId}" is missing from the validation closure.`,
        );
    }
    return {
        $schema: JSON_SCHEMA_DRAFT_2020_12,
        $ref: `#/$defs/${escapeJsonPointerSegment(rootDefinitionKey)}`,
        $defs: definitions,
    };
}

export function createWorkflowContractSchemaCompilationRegistry(
    contracts: WorkflowContractSchemas,
): WorkflowContractSchemaCompilationRegistry {
    const ajv = createAjv();
    const registeredContractIds = new Set<string>();

    const resolveRoot = (
        rootContractId: string,
        rootSchema?: Readonly<Record<string, unknown>>,
    ): {
        readonly rootContractId: string;
        readonly contracts: WorkflowContractSchemas;
    } => {
        const parsedRootId = ContractIdSchema.safeParse(rootContractId);
        if (!parsedRootId.success) {
            throw new WorkflowContractBundleError(
                `Contract identifier "${rootContractId}" is invalid.`,
                parsedRootId.error,
            );
        }
        const availableContracts =
            rootSchema !== undefined
            && contracts[parsedRootId.data] === undefined
                ? {
                    ...contracts,
                    [parsedRootId.data]: rootSchema,
                }
                : contracts;
        if (availableContracts[parsedRootId.data] === undefined) {
            throw new WorkflowContractBundleError(
                `Contract "${rootContractId}" is unavailable for validation.`,
            );
        }
        return {
            rootContractId: parsedRootId.data,
            contracts: availableContracts,
        };
    };
    const assertCompiles = (
        rootContractId: string,
        rootSchema?: Readonly<Record<string, unknown>>,
    ): void => {
        const resolved = resolveRoot(rootContractId, rootSchema);
        const contractIds = collectContractClosure(
            resolved.rootContractId,
            resolved.contracts,
        );
        try {
            for (const contractId of contractIds) {
                if (registeredContractIds.has(contractId)) continue;
                const schema = resolved.contracts[contractId];
                if (schema === undefined) {
                    throw new WorkflowContractBundleError(
                        `Contract "${contractId}" is unavailable for validation.`,
                    );
                }
                ajv.addSchema(schema, contractId);
                registeredContractIds.add(contractId);
            }
            const compiledRoot = ajv.getSchema(resolved.rootContractId);
            if (compiledRoot === undefined) {
                throw new Error(
                    'Draft 2020-12 root validator is unavailable after compilation.',
                );
            }
        } catch (error) {
            if (error instanceof WorkflowContractBundleError) throw error;
            throw new WorkflowJsonSchemaCompilationError(errorMessage(error), error);
        }
    };
    return {
        assertContractValid(rootContractId: string): void {
            const resolved = resolveRoot(rootContractId);
            const schema = resolved.contracts[resolved.rootContractId];
            if (schema === undefined) {
                throw new WorkflowContractBundleError(
                    `Contract "${rootContractId}" is unavailable for validation.`,
                );
            }
            try {
                const valid = ajv.validateSchema(schema);
                if (!valid) {
                    throw new Error(formatAjvSchemaErrors(ajv.errors ?? []));
                }
                collectContractClosure(
                    resolved.rootContractId,
                    resolved.contracts,
                );
            } catch (error) {
                if (error instanceof WorkflowContractBundleError) throw error;
                if (error instanceof WorkflowJsonSchemaCompilationError) throw error;
                throw new WorkflowJsonSchemaCompilationError(errorMessage(error), error);
            }
        },
        assertCompiles,
    };
}

function collectContractClosure(
    rootContractId: string,
    contracts: WorkflowContractSchemas,
): string[] {
    const collected = new Set<string>();
    const pending = [rootContractId];
    while (pending.length > 0) {
        const contractId = pending.shift();
        if (contractId === undefined || collected.has(contractId)) continue;
        const schema = contracts[contractId];
        if (schema === undefined) {
            throw new WorkflowContractBundleError(
                `Contract "${contractId}" is unavailable for validation.`,
            );
        }
        collected.add(contractId);
        const referencedIds = new Set<string>();
        collectExternalReferences(schema, contractId, referencedIds);
        for (const referencedId of [...referencedIds].sort()) {
            if (!collected.has(referencedId) && !pending.includes(referencedId)) {
                pending.push(referencedId);
            }
        }
        pending.sort();
    }
    return [...collected].sort();
}

function collectExternalReferences(
    value: unknown,
    currentContractId: string,
    references: Set<string>,
): void {
    if (Array.isArray(value)) {
        for (const nested of value) {
            collectExternalReferences(nested, currentContractId, references);
        }
        return;
    }
    if (!isRecord(value)) return;
    for (const [key, nested] of Object.entries(value)) {
        if (key === '$ref' && typeof nested === 'string') {
            const hashIndex = nested.indexOf('#');
            const referencedId = hashIndex < 0 ? nested : nested.slice(0, hashIndex);
            if (referencedId.length === 0) continue;
            const parsed = ContractIdSchema.safeParse(referencedId);
            if (!parsed.success) {
                throw new WorkflowContractBundleError(
                    `Contract "${currentContractId}" contains invalid reference "${nested}".`,
                    parsed.error,
                );
            }
            references.add(parsed.data);
            continue;
        }
        collectExternalReferences(nested, currentContractId, references);
    }
}

function createValidatorVariant(
): ValidatorVariant {
    return {
        cache: new WeakMap<object, CompiledWorkflowJsonSchema>(),
    };
}

function selectValidatorVariant(
    options: WorkflowJsonSchemaCompileOptions,
): ValidatorVariant {
    if (options.projectAdditionalProperties) {
        return options.applyDefaults === false
            ? validatorVariants.projectingWithoutDefaults
            : validatorVariants.projecting;
    }
    return options.applyDefaults === false
        ? validatorVariants.strictWithoutDefaults
        : validatorVariants.strict;
}

function createAjv(): Ajv2020 {
    const options: Options = {
        addUsedSchema: false,
        allErrors: true,
        allowUnionTypes: true,
        coerceTypes: false,
        ownProperties: true,
        strictSchema: true,
        strictTypes: false,
        strictTuples: false,
        strictRequired: false,
        unevaluated: true,
        validateFormats: true,
    };
    const ajv = new Ajv2020(options);
    addFormats(ajv);
    return ajv;
}

function formatAjvSchemaErrors(errors: readonly ErrorObject[] | null | undefined): string {
    if (!errors || errors.length === 0) {
        return 'Draft 2020-12 schema validation failed.';
    }
    return errors
        .slice(0, MAX_WORKFLOW_JSON_SCHEMA_ISSUES)
        .map((issue) => `${issue.instancePath || '$'}: ${issue.message ?? issue.keyword}`)
        .join('; ');
}

type WorkflowJsonSchemaLocation = {
    readonly schema: WorkflowJsonSchema;
    readonly schemaPath: string;
};

type WorkflowJsonSchemaNormalizationResult = {
    readonly value: unknown;
    readonly defaultApplied: boolean;
    readonly unionSelectionFailed: boolean;
};

type WorkflowJsonSchemaNormalizationContext = {
    readonly ajv: Ajv2020;
    readonly applyDefaults: boolean;
    readonly projectAdditionalProperties: boolean;
    readonly rootSchema: WorkflowJsonSchema;
    readonly activeReferences: Set<string>;
};

function createNormalizationContext(
    rootSchema: WorkflowJsonSchema,
    ajv: Ajv2020,
    options: WorkflowJsonSchemaCompileOptions,
): WorkflowJsonSchemaNormalizationContext | null {
    const applyDefaults = options.applyDefaults !== false;
    const projectAdditionalProperties = options.projectAdditionalProperties === true;
    if (!applyDefaults && !projectAdditionalProperties) return null;
    return {
        ajv,
        applyDefaults,
        projectAdditionalProperties,
        rootSchema,
        activeReferences: new Set<string>(),
    };
}

function normalizeWorkflowJsonSchemaValue(
    location: WorkflowJsonSchemaLocation,
    value: unknown,
    allowDefault: boolean,
    instancePath: string,
    context: WorkflowJsonSchemaNormalizationContext,
): WorkflowJsonSchemaNormalizationResult {
    if (typeof location.schema === 'boolean') {
        return normalizationResult(value);
    }
    const schema = location.schema;
    let candidate = value;
    let defaultApplied = false;
    let unionSelectionFailed = false;

    if (
        context.applyDefaults
        && allowDefault
        && candidate === undefined
        && hasOwnProperty(schema, 'default')
    ) {
        candidate = cloneJsonValue(schema.default);
        defaultApplied = true;
    }

    if (typeof schema.$ref === 'string') {
        const referenced = resolveLocalSchemaLocation(
            context.rootSchema,
            schema.$ref,
        );
        if (referenced !== null) {
            const referenceKey = `${referenced.schemaPath}\u0000${instancePath}`;
            if (!context.activeReferences.has(referenceKey)) {
                context.activeReferences.add(referenceKey);
                try {
                    const normalized = normalizeWorkflowJsonSchemaValue(
                        referenced,
                        candidate,
                        allowDefault,
                        instancePath,
                        context,
                    );
                    candidate = normalized.value;
                    defaultApplied ||= normalized.defaultApplied;
                    unionSelectionFailed ||= normalized.unionSelectionFailed;
                } finally {
                    context.activeReferences.delete(referenceKey);
                }
            }
        }
    }

    const allOf = schemaArrayLocations(schema.allOf, location.schemaPath, 'allOf');
    for (const nestedLocation of allOf) {
        const normalized = normalizeWorkflowJsonSchemaValue(
            nestedLocation,
            candidate,
            allowDefault,
            instancePath,
            context,
        );
        candidate = normalized.value;
        defaultApplied ||= normalized.defaultApplied;
        unionSelectionFailed ||= normalized.unionSelectionFailed;
    }

    const oneOf = schemaArrayLocations(schema.oneOf, location.schemaPath, 'oneOf');
    if (oneOf.length > 0) {
        const normalized = normalizeWorkflowJsonSchemaUnion(
            oneOf,
            'oneOf',
            candidate,
            allowDefault,
            instancePath,
            context,
        );
        candidate = normalized.value;
        defaultApplied ||= normalized.defaultApplied;
        unionSelectionFailed ||= normalized.unionSelectionFailed;
    }

    const anyOf = schemaArrayLocations(schema.anyOf, location.schemaPath, 'anyOf');
    if (anyOf.length > 0) {
        const normalized = normalizeWorkflowJsonSchemaUnion(
            anyOf,
            'anyOf',
            candidate,
            allowDefault,
            instancePath,
            context,
        );
        candidate = normalized.value;
        defaultApplied ||= normalized.defaultApplied;
        unionSelectionFailed ||= normalized.unionSelectionFailed;
    }

    if (isWorkflowJsonSchemaValue(schema.if)) {
        const ifLocation = childSchemaLocation(location.schemaPath, 'if', schema.if);
        const branchKey = validateSchemaLocation(ifLocation, candidate, context)
            ? 'then'
            : 'else';
        const branchSchema = schema[branchKey];
        if (isWorkflowJsonSchemaValue(branchSchema)) {
            const normalized = normalizeWorkflowJsonSchemaValue(
                childSchemaLocation(location.schemaPath, branchKey, branchSchema),
                candidate,
                allowDefault,
                instancePath,
                context,
            );
            candidate = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    if (isRecord(candidate)) {
        const normalized = normalizeWorkflowJsonSchemaObject(
            {...location, schema},
            candidate,
            instancePath,
            context,
        );
        candidate = normalized.value;
        defaultApplied ||= normalized.defaultApplied;
        unionSelectionFailed ||= normalized.unionSelectionFailed;
    } else if (Array.isArray(candidate)) {
        const normalized = normalizeWorkflowJsonSchemaArray(
            {...location, schema},
            candidate,
            instancePath,
            context,
        );
        candidate = normalized.value;
        defaultApplied ||= normalized.defaultApplied;
        unionSelectionFailed ||= normalized.unionSelectionFailed;
    }

    if (
        context.projectAdditionalProperties
        && schema.unevaluatedProperties === false
        && !unionSelectionFailed
    ) {
        projectUnevaluatedProperties(location, candidate, context);
    }

    return {
        value: candidate,
        defaultApplied,
        unionSelectionFailed,
    };
}

function normalizeWorkflowJsonSchemaUnion(
    branches: readonly WorkflowJsonSchemaLocation[],
    keyword: 'anyOf' | 'oneOf',
    value: unknown,
    allowDefault: boolean,
    instancePath: string,
    context: WorkflowJsonSchemaNormalizationContext,
): WorkflowJsonSchemaNormalizationResult {
    const viable: Array<Readonly<{
        normalized: WorkflowJsonSchemaNormalizationResult;
        projectionLoss: number;
        branchIndex: number;
    }>> = [];
    for (const [branchIndex, branch] of branches.entries()) {
        const normalized = normalizeWorkflowJsonSchemaValue(
            branch,
            cloneJsonValue(value),
            allowDefault,
            instancePath,
            context,
        );
        if (
            !normalized.unionSelectionFailed
            && validateSchemaLocation(branch, normalized.value, context)
        ) {
            viable.push({
                normalized,
                projectionLoss: workflowJsonProjectionLoss(value, normalized.value),
                branchIndex,
            });
        }
    }
    if (viable.length === 0) {
        return normalizationResult(value, false, true);
    }
    viable.sort((left, right) =>
        left.projectionLoss - right.projectionLoss
        || left.branchIndex - right.branchIndex
    );
    if (keyword === 'anyOf') {
        return viable[0]?.normalized ?? normalizationResult(value, false, true);
    }

    for (const {normalized} of viable) {
        const passingBranches = branches.reduce(
            (count, branch) =>
                count + (validateSchemaLocation(branch, normalized.value, context) ? 1 : 0),
            0,
        );
        if (passingBranches === 1) return normalized;
    }
    const deterministic = viable[0]?.normalized ?? normalizationResult(value, false, true);
    return {
        ...deterministic,
        unionSelectionFailed: true,
    };
}

function workflowJsonProjectionLoss(original: unknown, normalized: unknown): number {
    if (Object.is(original, normalized)) return 0;
    if (Array.isArray(original) && Array.isArray(normalized)) {
        let loss = 0;
        for (let index = 0; index < original.length; index += 1) {
            loss += index < normalized.length
                ? workflowJsonProjectionLoss(original[index], normalized[index])
                : 1 + workflowJsonInformationCost(original[index]);
        }
        return loss;
    }
    if (isRecord(original) && isRecord(normalized)) {
        let loss = 0;
        for (const [key, value] of Object.entries(original)) {
            loss += hasOwnProperty(normalized, key)
                ? workflowJsonProjectionLoss(value, normalized[key])
                : 1 + workflowJsonInformationCost(value);
        }
        return loss;
    }
    return workflowJsonInformationCost(original);
}

function workflowJsonInformationCost(value: unknown): number {
    if (Array.isArray(value)) {
        return 1 + value.reduce<number>(
            (cost, nested) => cost + 1 + workflowJsonInformationCost(nested),
            0,
        );
    }
    if (isRecord(value)) {
        return 1 + Object.values(value).reduce<number>(
            (cost, nested) => cost + 1 + workflowJsonInformationCost(nested),
            0,
        );
    }
    return 1;
}

function normalizeWorkflowJsonSchemaObject(
    location: WorkflowJsonSchemaLocation & {readonly schema: Readonly<Record<string, unknown>>},
    candidate: Record<string, unknown>,
    instancePath: string,
    context: WorkflowJsonSchemaNormalizationContext,
): WorkflowJsonSchemaNormalizationResult {
    const properties = isRecord(location.schema.properties)
        ? location.schema.properties
        : {};
    const patterns = schemaPatternLocations(
        location.schema.patternProperties,
        location.schemaPath,
    );
    let defaultApplied = false;
    let unionSelectionFailed = false;

    for (const [property, propertySchema] of Object.entries(properties)) {
        if (!isWorkflowJsonSchemaValue(propertySchema)) continue;
        const exists = hasOwnProperty(candidate, property);
        const normalized = normalizeWorkflowJsonSchemaValue(
            childSchemaLocation(
                appendSchemaPath(location.schemaPath, 'properties'),
                property,
                propertySchema,
            ),
            exists ? candidate[property] : undefined,
            true,
            appendInstancePath(instancePath, property),
            context,
        );
        if (exists || normalized.defaultApplied) {
            candidate[property] = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    for (const property of Object.keys(candidate)) {
        for (const pattern of patterns) {
            if (!pattern.expression.test(property)) continue;
            const normalized = normalizeWorkflowJsonSchemaValue(
                pattern.location,
                candidate[property],
                false,
                appendInstancePath(instancePath, property),
                context,
            );
            candidate[property] = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    const additionalProperties = location.schema.additionalProperties;
    if (isWorkflowJsonSchemaValue(additionalProperties)) {
        const additionalLocation = childSchemaLocation(
            location.schemaPath,
            'additionalProperties',
            additionalProperties,
        );
        for (const property of Object.keys(candidate)) {
            if (
                hasOwnProperty(properties, property)
                || patterns.some((pattern) => pattern.expression.test(property))
            ) {
                continue;
            }
            if (additionalProperties === false) continue;
            const normalized = normalizeWorkflowJsonSchemaValue(
                additionalLocation,
                candidate[property],
                false,
                appendInstancePath(instancePath, property),
                context,
            );
            candidate[property] = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    if (isRecord(location.schema.dependentSchemas)) {
        for (const [property, dependentSchema] of Object.entries(location.schema.dependentSchemas)) {
            if (
                !hasOwnProperty(candidate, property)
                || !isWorkflowJsonSchemaValue(dependentSchema)
            ) {
                continue;
            }
            const normalized = normalizeWorkflowJsonSchemaValue(
                childSchemaLocation(
                    appendSchemaPath(location.schemaPath, 'dependentSchemas'),
                    property,
                    dependentSchema,
                ),
                candidate,
                false,
                instancePath,
                context,
            );
            if (isRecord(normalized.value)) {
                candidate = normalized.value;
            }
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    if (
        context.projectAdditionalProperties
        && location.schema.additionalProperties === false
    ) {
        for (const property of Object.keys(candidate)) {
            if (
                hasOwnProperty(properties, property)
                || patterns.some((pattern) => pattern.expression.test(property))
            ) {
                continue;
            }
            Reflect.deleteProperty(candidate, property);
        }
    }

    return {
        value: candidate,
        defaultApplied,
        unionSelectionFailed,
    };
}

function normalizeWorkflowJsonSchemaArray(
    location: WorkflowJsonSchemaLocation & {readonly schema: Readonly<Record<string, unknown>>},
    candidate: unknown[],
    instancePath: string,
    context: WorkflowJsonSchemaNormalizationContext,
): WorkflowJsonSchemaNormalizationResult {
    const prefixItems = schemaArrayLocations(
        location.schema.prefixItems,
        location.schemaPath,
        'prefixItems',
    );
    let defaultApplied = false;
    let unionSelectionFailed = false;
    for (const [index, itemLocation] of prefixItems.entries()) {
        const exists = index < candidate.length;
        const normalized = normalizeWorkflowJsonSchemaValue(
            itemLocation,
            exists ? candidate[index] : undefined,
            true,
            appendInstancePath(instancePath, String(index)),
            context,
        );
        if (exists) {
            candidate[index] = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        } else if (normalized.defaultApplied && index === candidate.length) {
            candidate.push(normalized.value);
            defaultApplied = true;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    if (isWorkflowJsonSchemaValue(location.schema.items)) {
        const itemsLocation = childSchemaLocation(
            location.schemaPath,
            'items',
            location.schema.items,
        );
        for (let index = prefixItems.length; index < candidate.length; index += 1) {
            const normalized = normalizeWorkflowJsonSchemaValue(
                itemsLocation,
                candidate[index],
                false,
                appendInstancePath(instancePath, String(index)),
                context,
            );
            candidate[index] = normalized.value;
            defaultApplied ||= normalized.defaultApplied;
            unionSelectionFailed ||= normalized.unionSelectionFailed;
        }
    }

    return {
        value: candidate,
        defaultApplied,
        unionSelectionFailed,
    };
}

function projectUnevaluatedProperties(
    location: WorkflowJsonSchemaLocation,
    candidate: unknown,
    context: WorkflowJsonSchemaNormalizationContext,
): void {
    const validate = validatorForSchemaLocation(location, context);
    for (let pass = 0; pass < MAX_WORKFLOW_JSON_SCHEMA_PROJECTION_PASSES; pass += 1) {
        if (validate(candidate)) return;
        let removed = false;
        for (const error of validate.errors ?? []) {
            if (error.keyword !== 'unevaluatedProperties' || !isRecord(error.params)) continue;
            const property = error.params.unevaluatedProperty;
            if (typeof property !== 'string') continue;
            const target = resolveJsonPointerObject(candidate, error.instancePath);
            if (target === null || !hasOwnProperty(target, property)) continue;
            Reflect.deleteProperty(target, property);
            removed = true;
        }
        if (!removed) return;
    }
}

function validateSchemaLocation(
    location: WorkflowJsonSchemaLocation,
    value: unknown,
    context: WorkflowJsonSchemaNormalizationContext,
): boolean {
    if (typeof location.schema === 'boolean') return location.schema;
    return validatorForSchemaLocation(location, context)(value);
}

function validatorForSchemaLocation(
    location: WorkflowJsonSchemaLocation,
    context: WorkflowJsonSchemaNormalizationContext,
): ValidateFunction {
    const schemaUri = location.schemaPath.length === 0
        ? NORMALIZATION_SCHEMA_ID
        : `${NORMALIZATION_SCHEMA_ID}#${encodeURI(location.schemaPath)}`;
    const validate = context.ajv.getSchema(schemaUri);
    if (validate === undefined) {
        throw new WorkflowJsonSchemaCompilationError(
            `Draft 2020-12 validator is unavailable for schema path "${location.schemaPath}".`,
        );
    }
    return validate;
}

function schemaArrayLocations(
    value: unknown,
    parentPath: string,
    keyword: string,
): WorkflowJsonSchemaLocation[] {
    if (!Array.isArray(value)) return [];
    const keywordPath = appendSchemaPath(parentPath, keyword);
    return value.flatMap((schema, index) =>
        isWorkflowJsonSchemaValue(schema)
            ? [{
                schema,
                schemaPath: appendSchemaPath(keywordPath, String(index)),
            }]
            : []
    );
}

function schemaPatternLocations(
    value: unknown,
    parentPath: string,
): Array<{
    readonly expression: RegExp;
    readonly location: WorkflowJsonSchemaLocation;
}> {
    if (!isRecord(value)) return [];
    const patternPath = appendSchemaPath(parentPath, 'patternProperties');
    return Object.entries(value).flatMap(([pattern, schema]) =>
        isWorkflowJsonSchemaValue(schema)
            ? [{
                expression: new RegExp(pattern, 'u'),
                location: {
                    schema,
                    schemaPath: appendSchemaPath(patternPath, pattern),
                },
            }]
            : []
    );
}

function childSchemaLocation(
    parentPath: string,
    keyword: string,
    schema: WorkflowJsonSchema,
): WorkflowJsonSchemaLocation {
    return {
        schema,
        schemaPath: appendSchemaPath(parentPath, keyword),
    };
}

function resolveLocalSchemaLocation(
    rootSchema: WorkflowJsonSchema,
    reference: string,
): WorkflowJsonSchemaLocation | null {
    const fragment = localReferenceFragment(rootSchema, reference);
    if (fragment === null) return null;
    const decodedFragment = decodeUriFragment(fragment);
    if (decodedFragment === null) return null;
    if (decodedFragment.length === 0) {
        return {schema: rootSchema, schemaPath: ''};
    }
    const schemaPath = decodedFragment.startsWith('/')
        ? canonicalJsonPointer(decodedFragment)
        : typeof rootSchema === 'boolean'
            ? null
            : findSchemaAnchorPointer(rootSchema, decodedFragment);
    if (schemaPath === null) return null;
    const target = resolveJsonPointerValue(rootSchema, schemaPath);
    return isWorkflowJsonSchemaValue(target)
        ? {schema: target, schemaPath}
        : null;
}

function localReferenceFragment(
    rootSchema: WorkflowJsonSchema,
    reference: string,
): string | null {
    if (reference.startsWith('#')) return reference.slice(1);
    const hashIndex = reference.indexOf('#');
    const referenceId = hashIndex < 0 ? reference : reference.slice(0, hashIndex);
    if (
        typeof rootSchema === 'boolean'
        || typeof rootSchema.$id !== 'string'
        || rootSchema.$id !== referenceId
    ) {
        return null;
    }
    return hashIndex < 0 ? '' : reference.slice(hashIndex + 1);
}

function resolveJsonPointerValue(root: unknown, pointer: string): unknown {
    if (pointer.length === 0) return root;
    if (!pointer.startsWith('/')) return undefined;
    let current = root;
    for (const encodedSegment of pointer.slice(1).split('/')) {
        const segment = decodeJsonPointerSegment(encodedSegment);
        if (Array.isArray(current)) {
            if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return undefined;
            const index = Number(segment);
            if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
            current = current[index];
        } else if (isRecord(current) && hasOwnProperty(current, segment)) {
            current = current[segment];
        } else {
            return undefined;
        }
    }
    return current;
}

function canonicalJsonPointer(pointer: string): string {
    return `/${pointer
        .slice(1)
        .split('/')
        .map((segment) => escapeJsonPointerSegment(decodeJsonPointerSegment(segment)))
        .join('/')}`;
}

function appendSchemaPath(path: string, segment: string): string {
    return `${path}/${escapeJsonPointerSegment(segment)}`;
}

function appendInstancePath(path: string, segment: string): string {
    return `${path}/${encodeJsonPointerSegment(segment)}`;
}

function isWorkflowJsonSchemaValue(value: unknown): value is WorkflowJsonSchema {
    return typeof value === 'boolean' || isRecord(value);
}

function normalizationResult(
    value: unknown,
    defaultApplied: boolean = false,
    unionSelectionFailed: boolean = false,
): WorkflowJsonSchemaNormalizationResult {
    return {value, defaultApplied, unionSelectionFailed};
}

function resolveJsonPointerObject(
    candidate: unknown,
    instancePath: string,
): Record<string, unknown> | null {
    let current = candidate;
    if (instancePath.length > 0) {
        if (!instancePath.startsWith('/')) return null;
        for (const encodedSegment of instancePath.slice(1).split('/')) {
            const segment = decodeJsonPointerSegment(encodedSegment);
            if (Array.isArray(current)) {
                if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return null;
                const index = Number(segment);
                if (!Number.isSafeInteger(index) || index >= current.length) return null;
                current = current[index];
            } else if (isRecord(current) && hasOwnProperty(current, segment)) {
                current = current[segment];
            } else {
                return null;
            }
        }
    }
    return isRecord(current) ? current : null;
}

function toValidationIssue(error: ErrorObject): WorkflowJsonSchemaValidationIssue {
    const instancePath = appendErrorProperty(error.instancePath, error);
    return boundValidationIssue({
        instancePath,
        schemaPath: error.schemaPath,
        keyword: error.keyword,
        message: error.message ?? `failed ${error.keyword} validation`,
    });
}

function boundValidationIssue(
    issue: WorkflowJsonSchemaValidationIssue,
): WorkflowJsonSchemaValidationIssue {
    return {
        instancePath: truncateDiagnosticPart(
            issue.instancePath,
            MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH,
        ),
        schemaPath: truncateDiagnosticPart(
            issue.schemaPath,
            MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH,
        ),
        keyword: truncateDiagnosticPart(
            issue.keyword,
            MAX_WORKFLOW_JSON_SCHEMA_KEYWORD_LENGTH,
        ),
        message: truncateDiagnosticPart(
            issue.message,
            MAX_WORKFLOW_JSON_SCHEMA_MESSAGE_LENGTH,
        ),
    };
}

function appendErrorProperty(instancePath: string, error: ErrorObject): string {
    const params: unknown = error.params;
    if (!isRecord(params)) return instancePath;
    if (error.keyword === 'required' || error.keyword === 'dependentRequired') {
        const missingProperty = params.missingProperty;
        if (typeof missingProperty === 'string') {
            return `${instancePath}/${encodeJsonPointerSegment(missingProperty)}`;
        }
    }
    if (error.keyword === 'additionalProperties') {
        const additionalProperty = params.additionalProperty;
        if (typeof additionalProperty === 'string') {
            return `${instancePath}/${encodeJsonPointerSegment(additionalProperty)}`;
        }
    }
    if (error.keyword === 'unevaluatedProperties') {
        const unevaluatedProperty = params.unevaluatedProperty;
        if (typeof unevaluatedProperty === 'string') {
            return `${instancePath}/${encodeJsonPointerSegment(unevaluatedProperty)}`;
        }
    }
    return instancePath;
}

function truncateDiagnosticPart(value: string, maximumLength: number): string {
    if (value.length <= maximumLength) return value;
    return `${value.slice(0, maximumLength - 1)}…`;
}

function formatInstancePath(instancePath: string): string {
    if (instancePath.length === 0) return '(root)';
    const segments = instancePath.slice(1).split('/').map((segment) =>
        segment.replace(/~1/gu, '/').replace(/~0/gu, '~')
    );
    let result = '';
    for (const segment of segments) {
        if (/^(?:0|[1-9][0-9]*)$/u.test(segment)) {
            result += `[${segment}]`;
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)) {
            result += result.length === 0 ? segment : `.${segment}`;
        } else {
            result += `[${JSON.stringify(segment)}]`;
        }
    }
    return result;
}

function rewriteBundledContractSchema(
    value: unknown,
    currentContractId: string,
    contracts: WorkflowContractSchemas,
    definitionKeys: ReadonlyMap<string, string>,
): unknown {
    if (Array.isArray(value)) {
        return value.map((item) =>
            rewriteBundledContractSchema(
                item,
                currentContractId,
                contracts,
                definitionKeys,
            )
        );
    }
    if (!isRecord(value)) return value;
    const rewritten: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        if (key === '$id' || key === '$anchor') continue;
        if (key === '$ref' && typeof nested === 'string') {
            rewritten[key] = rewriteBundledContractReference(
                nested,
                currentContractId,
                contracts,
                definitionKeys,
            );
            continue;
        }
        rewritten[key] = rewriteBundledContractSchema(
            nested,
            currentContractId,
            contracts,
            definitionKeys,
        );
    }
    return rewritten;
}

function rewriteBundledContractReference(
    reference: string,
    currentContractId: string,
    contracts: WorkflowContractSchemas,
    definitionKeys: ReadonlyMap<string, string>,
): string {
    const hashIndex = reference.indexOf('#');
    const referencedId = hashIndex < 0 ? reference : reference.slice(0, hashIndex);
    const targetContractId = referencedId.length === 0
        ? currentContractId
        : referencedId;
    const parsedTargetId = ContractIdSchema.safeParse(targetContractId);
    if (!parsedTargetId.success) {
        throw new WorkflowContractBundleError(
            `Contract "${currentContractId}" contains invalid reference "${reference}".`,
            parsedTargetId.error,
        );
    }
    const targetSchema = contracts[parsedTargetId.data];
    const targetDefinitionKey = definitionKeys.get(parsedTargetId.data);
    if (targetSchema === undefined || targetDefinitionKey === undefined) {
        throw new WorkflowContractBundleError(
            `Contract "${currentContractId}" references unavailable contract `
            + `"${parsedTargetId.data}".`,
        );
    }
    const definitionPointer = `#/$defs/${escapeJsonPointerSegment(targetDefinitionKey)}`;
    if (hashIndex < 0 || hashIndex === reference.length - 1) {
        return definitionPointer;
    }
    const fragment = reference.slice(hashIndex + 1);
    if (fragment.startsWith('/')) return `${definitionPointer}${fragment}`;
    const decodedAnchor = decodeUriFragment(fragment);
    const anchorPointer = decodedAnchor === null
        ? null
        : findSchemaAnchorPointer(targetSchema, decodedAnchor);
    if (anchorPointer === null) {
        throw new WorkflowContractBundleError(
            `Contract "${currentContractId}" references unknown anchor `
            + `"${fragment}" in "${parsedTargetId.data}".`,
        );
    }
    return `${definitionPointer}${anchorPointer}`;
}

function findSchemaAnchorPointer(
    schema: Readonly<Record<string, unknown>>,
    anchor: string,
): string | null {
    const visit = (value: unknown, path: readonly string[]): string | null => {
        if (!isRecord(value)) {
            if (Array.isArray(value)) {
                for (const [index, nested] of value.entries()) {
                    const found = visit(nested, [...path, String(index)]);
                    if (found !== null) return found;
                }
            }
            return null;
        }
        if (value.$anchor === anchor) {
            return path.length === 0
                ? ''
                : `/${path.map(escapeJsonPointerSegment).join('/')}`;
        }
        for (const [key, nested] of Object.entries(value)) {
            const found = visit(nested, [...path, key]);
            if (found !== null) return found;
        }
        return null;
    };
    return visit(schema, []);
}

function decodeUriFragment(value: string): string | null {
    try {
        return decodeURIComponent(value);
    } catch {
        return null;
    }
}

function encodeJsonPointerSegment(value: string): string {
    return value.replace(/~/gu, '~0').replace(/\//gu, '~1');
}

function decodeJsonPointerSegment(value: string): string {
    return value.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

function hasOwnProperty(
    value: Readonly<Record<string, unknown>>,
    property: string,
): boolean {
    return Object.prototype.hasOwnProperty.call(value, property);
}

function escapeJsonPointerSegment(value: string): string {
    return encodeJsonPointerSegment(value);
}

function cloneJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(cloneJsonValue);
    if (isRecord(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, nested]) => [
                key,
                cloneJsonValue(nested),
            ]),
        );
    }
    return value;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

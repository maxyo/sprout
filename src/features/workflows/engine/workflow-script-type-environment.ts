import ts from 'typescript';
import {stableJson, stableSha256} from './common';
import type {ZodScriptNamedType} from './zod-script-bridge';

export type WorkflowScriptVariable = Readonly<{name: string; type: string}>;
export type WorkflowScriptContractType = Readonly<{
    contractId: string;
    schemaDigest: string;
    scriptType: string;
    environmentDigest: string;
}>;
export type WorkflowScriptContractTypeBinding = WorkflowScriptContractType & Readonly<{role: string}>;
export type WorkflowScriptTypeEnvironmentDescriptor = Readonly<{
    digest: string;
    namedTypes: readonly ZodScriptNamedType[];
    variables: readonly WorkflowScriptVariable[];
    contractBindings: readonly WorkflowScriptContractTypeBinding[];
}>;
export type WorkflowScriptExpressionCheck = Readonly<{type: string}>;
export type WorkflowScriptExpressionChecker = (
    source: string,
    environment: WorkflowScriptTypeEnvironmentDescriptor,
) => WorkflowScriptExpressionCheck;

export class WorkflowScriptTypeEnvironmentError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowScriptTypeEnvironmentError';
    }
}

export const WORKFLOW_SCRIPT_ENVIRONMENT_VERSION = 1 as const;

export function createWorkflowScriptTypeEnvironmentDescriptor(input: Readonly<{
    namedTypes: readonly ZodScriptNamedType[];
    variables: readonly WorkflowScriptVariable[];
    contractBindings?: readonly WorkflowScriptContractTypeBinding[];
}>): WorkflowScriptTypeEnvironmentDescriptor {
    const namedTypes = normalizeUnique(input.namedTypes.map((type) => Object.freeze({
        name: requireIdentifier(type.name, 'JavaScript named type'),
        fields: Object.freeze(Object.fromEntries(Object.entries(type.fields)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, value]) => [name, requireType(value)]))),
        ...(type.optionalFields === undefined ? {} : {
            optionalFields: Object.freeze([...new Set(type.optionalFields)].sort()),
        }),
        ...(type.additionalType === undefined ? {} : {additionalType: requireType(type.additionalType)}),
    })), (type) => type.name, 'named type');
    const variables = normalizeUnique(input.variables.map((variable) => Object.freeze({
        name: requireIdentifier(variable.name, 'JavaScript variable'),
        type: requireType(variable.type),
    })), (variable) => variable.name, 'variable');
    const contractBindings = normalizeUnique((input.contractBindings ?? []).map((binding) => Object.freeze({
        ...binding,
        scriptType: requireType(binding.scriptType),
    })), (binding) => binding.role, 'contract role');
    const body = {kind: 'workflow_script_type_environment', version: WORKFLOW_SCRIPT_ENVIRONMENT_VERSION,
        namedTypes, variables, contractBindings};
    const descriptor = Object.freeze({digest: stableSha256(body), namedTypes, variables, contractBindings});
    if (!validatedEnvironments.has(descriptor.digest)) {
        const {program, sourceFile} = createProgram(workflowScriptEnvironmentDeclarations(descriptor));
        assertNoDiagnostics(program, sourceFile);
        if (validatedEnvironments.size >= MAX_CHECKED_ENVIRONMENTS) {
            const oldest = validatedEnvironments.values().next().value;
            if (oldest !== undefined) validatedEnvironments.delete(oldest);
        }
        validatedEnvironments.add(descriptor.digest);
    }
    return descriptor;
}

function normalizeUnique<T>(items: readonly T[], key: (item: T) => string, label: string): readonly T[] {
    const byName = new Map<string, T>();
    for (const item of items) {
        const name = key(item);
        const existing = byName.get(name);
        if (existing !== undefined && stableJson(existing) !== stableJson(item)) {
            throw new WorkflowScriptTypeEnvironmentError(`JavaScript ${label} "${name}" has conflicting declarations.`);
        }
        byName.set(name, item);
    }
    return Object.freeze([...byName.values()].sort((a, b) => key(a).localeCompare(key(b))));
}

function requireIdentifier(value: string, label: string): string {
    if (!/^[A-Za-z_$][\w$]*$/u.test(value)) {
        throw new WorkflowScriptTypeEnvironmentError(`${label} has invalid identifier ${JSON.stringify(value)}.`);
    }
    return value;
}

function requireType(value: string): string {
    if (typeof value !== 'string' || !value.trim() || /@ts-|\/\*/u.test(value)) {
        throw new WorkflowScriptTypeEnvironmentError('JavaScript declarations must have an explicit safe TypeScript type.');
    }
    const source = ts.createSourceFile('type.ts', `type __Value = ${value};`, ts.ScriptTarget.ES2023, true);
    const containsAny = (node: ts.Node): boolean => node.kind === ts.SyntaxKind.AnyKeyword
        || (ts.forEachChild(node, (child) => containsAny(child) ? true : undefined) ?? false);
    if (containsAny(source) || source.statements.length !== 1) throw new WorkflowScriptTypeEnvironmentError('Unchecked any types are forbidden.');
    return value;
}

export const WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS: Readonly<Record<string, string>> = Object.freeze({
    status: 'string', errorCode: 'string | null', errorMessage: 'string | null', actionRefs: 'Array<unknown>',
});

export function workflowScriptSyntheticTypeName(workflowName: string, role: string, identity: unknown): string {
    const digest = stableSha256({workflowName, role, identity});
    return `SproutWorkflow_${digest.slice('sha256:'.length, 'sha256:'.length + 24)}`;
}

export const WORKFLOW_SCRIPT_HELPER_DECLARATIONS = `
export {};
type WorkflowScriptJsonValue = null | boolean | number | string | WorkflowScriptJsonValue[] | {[key: string]: WorkflowScriptJsonValue};
declare const JSON: Omit<typeof globalThis.JSON, "parse"> & {parse(text: string): unknown};
declare const Array: Omit<typeof globalThis.Array, "isArray"> & {
    new(length?: number): unknown[];
    (length?: number): unknown[];
    new<T>(...items: T[]): T[];
    <T>(...items: T[]): T[];
    isArray(value: unknown): value is unknown[];
};
declare function requirePresent<T>(value: T, message: string): NonNullable<T>;
declare function canonicalSha256(value: unknown): string;
declare function deterministicUuid(value: unknown): string;
declare function size(value: string | readonly unknown[] | object): number;
declare function take<T>(value: readonly T[], maximum: number): T[];
declare function requireMaxSize<T>(value: readonly T[], maximum: number): T[];
declare function requireNonEmpty<T>(value: readonly T[]): [T, ...T[]];
declare function truncateUtf8(value: string, maximum: number, suffix?: string): string;
declare function distinctBy<T, K>(value: readonly T[], selector: (item: T) => K): T[];
declare function indexBy<T>(value: readonly T[], selector: (item: T) => string): Record<string, T>;
declare function associateBy<T, V>(items: readonly T[], key: (item: T) => string, value: (item: T) => V): Record<string, V>;
declare function sortBy<T>(value: readonly T[], selector: (item: T) => null | boolean | string | number): T[];
declare function sumBy<T>(value: readonly T[], selector: (item: T) => number): number;
declare function compact<T>(value: readonly (T | null)[]): T[];
declare function enumerate<T>(value: readonly T[]): Array<{index: number; value: T}>;
declare function existsOne<T>(value: readonly T[], selector: (item: T) => boolean): boolean;
declare function lowerAscii(value: string): string;
declare function upperAscii(value: string): string;
declare function replaceAll(value: string, from: string, to: string): string;
declare function matches(value: string, pattern: string): boolean;
declare function bool(value: unknown): boolean;
declare function double(value: unknown): number;
declare function int(value: unknown): number;
declare function uint(value: unknown): number;
declare function string(value: unknown): string;
declare function dyn<T>(value: T): T;
declare function flattenOne<T>(value: readonly (readonly T[])[]): T[];
declare function mergeShallow<A extends object, B extends object>(left: A, right: B): Omit<A, keyof B> & B;
declare function contains(value: string | readonly unknown[], item: unknown): boolean;
declare function has<T>(value: T): value is Exclude<T, undefined>;
declare function workflowEqual(left: unknown, right: unknown): boolean;
declare function memberOf(value: unknown, collection: object | readonly unknown[]): boolean;
declare function workflowIndex<T>(value: readonly T[], index: number): T;
declare function workflowIndex<T>(value: Record<string, T>, index: string): T;
`;

const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.CommonJS,
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    allowUnreachableCode: false,
    types: [],
    lib: ['lib.es2023.d.ts'],
};
const librarySourceFiles = new Map<string, ts.SourceFile>();
const validatedEnvironments = new Set<string>();
const checkedExpressions = new Map<string, WorkflowScriptExpressionCheck>();
const MAX_CHECKED_EXPRESSIONS = 4096;
const MAX_CHECKED_ENVIRONMENTS = 512;

export function workflowScriptEnvironmentDeclarations(descriptor: WorkflowScriptTypeEnvironmentDescriptor): string {
    return [
        WORKFLOW_SCRIPT_HELPER_DECLARATIONS,
        ...descriptor.namedTypes.map((type) => {
            const optionalFields = new Set(type.optionalFields ?? []);
            const members = Object.entries(type.fields).map(([name, field]) =>
                `${JSON.stringify(name)}${optionalFields.has(name) ? '?' : ''}: ${field};`);
            if (type.additionalType !== undefined) members.push(`[key: string]: ${type.additionalType};`);
            return `type ${type.name} = {${members.join('\n')}};`;
        }),
        ...descriptor.variables.map((variable) => `declare const ${variable.name}: ${variable.type};`),
    ].join('\n');
}

export type WorkflowScriptTypeInspection = Readonly<{
    checker: ts.TypeChecker;
    type: ts.Type;
    expression: ts.Expression;
}>;

export function inspectWorkflowScriptType(
    body: string,
    declarations: string,
): WorkflowScriptTypeInspection {
    assertPlainJavaScript(body);
    const source = `${declarations}\nconst __workflow_result = (${body});`;
    const {program, sourceFile} = createProgram(source);
    assertNoDiagnostics(program, sourceFile);
    const statement = sourceFile.statements[sourceFile.statements.length - 1];
    if (!ts.isVariableStatement(statement)) throw new WorkflowScriptTypeEnvironmentError('Missing expression result declaration.');
    const expression = statement.declarationList.declarations[0].initializer;
    if (expression === undefined) throw new WorkflowScriptTypeEnvironmentError('Missing expression result initializer.');
    const checker = program.getTypeChecker();
    const type = checker.getTypeAtLocation(expression);
    assertNoUncheckedExpressions(expression, checker);
    assertNoUnsafeType(type, checker, expression);
    return {checker, type, expression};
}

export function checkWorkflowScriptExpression(
    source: string,
    descriptor: WorkflowScriptTypeEnvironmentDescriptor,
): WorkflowScriptExpressionCheck {
    assertDescriptor(descriptor);
    const trimmed = source.trim();
    if (!trimmed.startsWith('${') || !trimmed.endsWith('}')) {
        throw new WorkflowScriptTypeEnvironmentError('Workflow JavaScript expression must be wrapped in ${...}.');
    }
    const cacheKey = `${descriptor.digest}\u0000${source}`;
    const cached = checkedExpressions.get(cacheKey);
    if (cached !== undefined) return cached;
    const inspected = inspectWorkflowScriptType(trimmed.slice(2, -1), workflowScriptEnvironmentDeclarations(descriptor));
    const result = Object.freeze({type: inspected.checker.typeToString(inspected.type, undefined, ts.TypeFormatFlags.NoTruncation)});
    if (checkedExpressions.size >= MAX_CHECKED_EXPRESSIONS) {
        const oldest = checkedExpressions.keys().next().value;
        if (oldest !== undefined) checkedExpressions.delete(oldest);
    }
    checkedExpressions.set(cacheKey, result);
    return result;
}

export function checkWorkflowScriptCode(
    source: string,
    descriptor: WorkflowScriptTypeEnvironmentDescriptor,
    outputType?: string,
    inputExpression = '{}',
): WorkflowScriptExpressionCheck {
    assertDescriptor(descriptor);
    assertPlainJavaScript(source);
    const declarations = workflowScriptEnvironmentDeclarations(descriptor);
    const text = `${declarations}\nconst __bindings = (${inputExpression});\n`
        + `function __workflow_code(inputs: typeof __bindings)${outputType === undefined ? '' : `: ${requireType(outputType)}`} {\n${source}\n}`;
    const {program, sourceFile} = createProgram(text);
    assertNoDiagnostics(program, sourceFile);
    const declaration = sourceFile.statements[sourceFile.statements.length - 1];
    if (!ts.isFunctionDeclaration(declaration)) throw new WorkflowScriptTypeEnvironmentError('Missing code function declaration.');
    const checker = program.getTypeChecker();
    const signature = checker.getSignatureFromDeclaration(declaration);
    if (signature === undefined) throw new WorkflowScriptTypeEnvironmentError('Missing code function signature.');
    const resultType = checker.getReturnTypeOfSignature(signature);
    if (declaration.body !== undefined) assertNoUncheckedExpressions(declaration.body, checker);
    assertNoUnsafeType(resultType, checker, declaration);
    return Object.freeze({type: checker.typeToString(resultType, undefined, ts.TypeFormatFlags.NoTruncation)});
}

function assertDescriptor(descriptor: WorkflowScriptTypeEnvironmentDescriptor): void {
    const expected = createWorkflowScriptTypeEnvironmentDescriptor(descriptor);
    if (expected.digest !== descriptor.digest) {
        throw new WorkflowScriptTypeEnvironmentError(`Workflow JavaScript type environment digest mismatch: expected "${expected.digest}", received "${descriptor.digest}".`);
    }
}

function createProgram(source: string): {program: ts.Program; sourceFile: ts.SourceFile} {
    const filename = '/__sprout_workflow__.ts';
    const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
    const host = ts.createCompilerHost(compilerOptions);
    const loadSource = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, onError) => {
        if (name === filename) return sourceFile;
        const cached = librarySourceFiles.get(name);
        if (cached !== undefined) return cached;
        const loaded = loadSource(name, languageVersion, onError);
        if (loaded !== undefined) librarySourceFiles.set(name, loaded);
        return loaded;
    };
    const exists = host.fileExists.bind(host);
    host.fileExists = (name) => name === filename || exists(name);
    const read = host.readFile.bind(host);
    host.readFile = (name) => name === filename ? source : read(name);
    return {program: ts.createProgram([filename], compilerOptions, host), sourceFile};
}

function assertNoDiagnostics(program: ts.Program, sourceFile: ts.SourceFile): void {
    const diagnostics = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)];
    if (diagnostics.length === 0) return;
    throw new WorkflowScriptTypeEnvironmentError('Workflow JavaScript failed type checking: '
        + diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')).join('; '));
}

function assertPlainJavaScript(source: string): void {
    const scanner = ts.createScanner(ts.ScriptTarget.ES2023, false, ts.LanguageVariant.Standard, source);
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
        if ((token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia)
            && /@ts-(?:ignore|expect-error|nocheck|check)|@(?:type|typedef|template|param|returns?)\b/u.test(scanner.getTokenText())) {
            throw new WorkflowScriptTypeEnvironmentError('Type directives and suppressions are forbidden in workflow JavaScript.');
        }
    }
    const parsed = ts.createSourceFile('workflow.ts', source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
        if (ts.isTypeNode(node) || ts.isAsExpression(node)
            || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
            || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)
            || ts.isSatisfiesExpression(node)) {
            throw new WorkflowScriptTypeEnvironmentError('Workflow code must be plain JavaScript without type assertions.');
        }
        ts.forEachChild(node, visit);
    };
    visit(parsed);
}

function assertNoUnsafeType(type: ts.Type, checker: ts.TypeChecker, node: ts.Node, seen = new Set<ts.Type>()): void {
    if (seen.has(type)) return;
    seen.add(type);
    if ((type.flags & ts.TypeFlags.Any) !== 0) throw new WorkflowScriptTypeEnvironmentError('Workflow JavaScript may not produce an unchecked any value.');
    if (type.isUnionOrIntersection()) type.types.forEach((member) => { assertNoUnsafeType(member, checker, node, seen); });
    if ((type.flags & ts.TypeFlags.Object) === 0) return;
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
        checker.getTypeArguments(type as ts.TypeReference).forEach((member) => { assertNoUnsafeType(member, checker, node, seen); });
        return;
    }
    for (const property of checker.getPropertiesOfType(type)) {
        assertNoUnsafeType(checker.getTypeOfSymbolAtLocation(property, node), checker, node, seen);
    }
    for (const indexKind of [ts.IndexKind.String, ts.IndexKind.Number]) {
        const indexedType = checker.getIndexTypeOfType(type, indexKind);
        if (indexedType !== undefined) assertNoUnsafeType(indexedType, checker, node, seen);
    }
}

function assertNoUncheckedExpressions(node: ts.Node, checker: ts.TypeChecker): void {
    if (ts.isExpression(node) && (checker.getTypeAtLocation(node).flags & ts.TypeFlags.Any) !== 0) {
        throw new WorkflowScriptTypeEnvironmentError('Workflow JavaScript may not use an unchecked any value.');
    }
    ts.forEachChild(node, (child) => { assertNoUncheckedExpressions(child, checker); });
}

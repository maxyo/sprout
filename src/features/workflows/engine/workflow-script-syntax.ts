import ts from 'typescript';
import {WORKFLOW_SCRIPT_HELPER_NAMES} from './workflow-script-helpers';

export const WORKFLOW_SCRIPT_ROOTS: ReadonlySet<string> = new Set([
    'inputs', 'steps', 'context', 'run', 'session', 'item', 'index', 'accumulator', 'iteration',
]);
const BUILTINS = new Set([
    'undefined', 'NaN', 'Infinity', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean',
    'Set', 'Map', 'RegExp', 'Error', 'TypeError', 'RangeError', 'encodeURIComponent', 'decodeURIComponent',
    'encodeURI', 'decodeURI', 'parseInt', 'parseFloat', 'isFinite', 'isNaN',
]);
const FORBIDDEN_NAMES = new Set([
    'process', 'global', 'globalThis', 'require', 'module', 'exports', 'eval', 'Function',
    'WebAssembly', 'Date', 'Promise', 'fetch', 'XMLHttpRequest', 'setTimeout', 'setInterval',
    'queueMicrotask', 'SharedArrayBuffer', 'Atomics', 'WeakRef', 'FinalizationRegistry',
]);
const FORBIDDEN_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SOURCE_BYTES = 262_144;
const MAX_NODES = 16_384;
const MAX_DEPTH = 128;

export class WorkflowScriptSyntaxError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'WorkflowScriptSyntaxError';
    }
}

export function workflowScriptSourceFile(source: string): ts.SourceFile {
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) throw new WorkflowScriptSyntaxError('JavaScript source is too large.');
    let file: ts.SourceFile;
    try {
        file = ts.createSourceFile('workflow.js', source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    } catch (error) {
        if (error instanceof RangeError) throw new WorkflowScriptSyntaxError('JavaScript syntax exceeds its complexity limit.');
        throw error;
    }
    const diagnostics = (file as ts.SourceFile & {readonly parseDiagnostics: readonly ts.Diagnostic[]}).parseDiagnostics;
    if (diagnostics.length > 0) {
        const diagnostic = diagnostics[0];
        const position = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
        throw new WorkflowScriptSyntaxError(`${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')} at ${position.line + 1}:${position.character + 1}.`);
    }
    return file;
}

export function parseWorkflowScriptExpression(body: string): ts.Expression {
    const file = workflowScriptSourceFile(`(${body}\n);`);
    const statement = file.statements[0];
    if (file.statements.length !== 1 || !ts.isExpressionStatement(statement)
        || !ts.isParenthesizedExpression(statement.expression)) {
        throw new WorkflowScriptSyntaxError('Expected exactly one JavaScript expression.');
    }
    validateWorkflowScriptAst(statement.expression.expression, 'expression');
    return statement.expression.expression;
}

export function parseWorkflowScriptCode(body: string): ts.FunctionDeclaration {
    const file = workflowScriptSourceFile(`function __workflow_code(inputs) {\n${body}\n}`);
    const statement = file.statements[0];
    if (file.statements.length !== 1 || !ts.isFunctionDeclaration(statement)
        || statement.body === undefined) throw new WorkflowScriptSyntaxError('Expected a JavaScript function body.');
    validateWorkflowScriptAst(statement, 'code');
    return statement;
}

export function validateWorkflowScriptAst(root: ts.Node, kind: 'expression' | 'code'): void {
    let count = 0;
    const visit = (node: ts.Node, depth: number): void => {
        if (++count > MAX_NODES || depth > MAX_DEPTH) throw new WorkflowScriptSyntaxError('JavaScript syntax exceeds its complexity limit.');
        if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)
            || ts.isExportAssignment(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)
            || node.kind === ts.SyntaxKind.ImportKeyword || node.kind === ts.SyntaxKind.ThisKeyword
            || node.kind === ts.SyntaxKind.SuperKeyword || node.kind === ts.SyntaxKind.WithStatement
            || node.kind === ts.SyntaxKind.DebuggerStatement || ts.isAsExpression(node)
            || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)
            || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)
            || ts.isTypeNode(node) || ts.isTypeParameterDeclaration(node) || ts.isDecorator(node)) {
            throw new WorkflowScriptSyntaxError('Workflow code must be synchronous JavaScript without imports or ambient host access.');
        }
        if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
            throw new WorkflowScriptSyntaxError('Async functions are unavailable in workflow scripts.');
        }
        if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind !== ts.SyntaxKind.StaticKeyword)) {
            throw new WorkflowScriptSyntaxError('Write JavaScript without TypeScript modifiers.');
        }
        if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)
            || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.type !== undefined
            || (ts.isParameter(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node)) && node.questionToken !== undefined) {
            throw new WorkflowScriptSyntaxError('Write JavaScript without TypeScript annotations.');
        }
        if (ts.isIdentifier(node) && isReferenceIdentifier(node) && FORBIDDEN_NAMES.has(node.text)) {
            throw new WorkflowScriptSyntaxError(`Global "${node.text}" is unavailable in workflow scripts.`);
        }
        const property = ts.isPropertyAccessExpression(node) ? node.name.text
            : ts.isElementAccessExpression(node) ? staticString(node.argumentExpression)
                : ts.isBindingElement(node) && node.propertyName !== undefined ? propertyName(node.propertyName)
                    : ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)
                        || ts.isSetAccessorDeclaration(node) || ts.isPropertyDeclaration(node) ? propertyName(node.name) : null;
        if (property !== null && FORBIDDEN_PROPERTIES.has(property)) throw new WorkflowScriptSyntaxError(`Property "${property}" is unavailable.`);
        if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression)
            && node.expression.text === 'Math' && property === 'random') {
            throw new WorkflowScriptSyntaxError('Random values must be supplied as explicit workflow inputs.');
        }
        if (kind === 'expression' && (ts.isBinaryExpression(node)
            && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
            && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
            || ts.isPostfixUnaryExpression(node)
            || ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator))) {
            throw new WorkflowScriptSyntaxError('Assignments belong in a code step.');
        }
        ts.forEachChild(node, (child) => { visit(child, depth + 1); });
    };
    visit(root, 0);
    const text = root.getSourceFile().text;
    const checkComments = (node: ts.Node): void => {
        const comments = [...ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [],
            ...ts.getTrailingCommentRanges(text, node.getFullStart()) ?? [],
            ...ts.getTrailingCommentRanges(text, node.getEnd()) ?? []];
        for (const comment of comments) {
            const content = text.slice(comment.pos, comment.end);
            if (/@ts-(?:ignore|nocheck|expect-error)\b/u.test(content)
                || /@type\s*\{[^}]*\bany\b/u.test(content)) {
                throw new WorkflowScriptSyntaxError('Workflow scripts cannot disable type checking.');
            }
        }
        ts.forEachChild(node, checkComments);
    };
    checkComments(root.getSourceFile());
}

export function analyzeWorkflowScriptAst(root: ts.Node, kind: 'expression' | 'code'): Readonly<{
    stepReferences: readonly string[];
    pathRoots: readonly string[];
    sessionSources: readonly string[];
    referencePaths: readonly WorkflowScriptReference[];
}> {
    const stepReferences = new Set<string>();
    const pathRoots = new Set<string>();
    const sessionSources = new Set<string>();
    const referencePaths = new Map<string, WorkflowScriptReference>();
    function visit(node: ts.Node, inherited: ReadonlySet<string>): void {
        const locals = new Set(inherited);
        if (ts.isFunctionLike(node)) {
            for (const parameter of node.parameters) {
                if (kind === 'code' && node === root && ts.isIdentifier(parameter.name) && parameter.name.text === 'inputs') continue;
                collectBindingNames(parameter.name, locals);
            }
            if ('name' in node && node.name !== undefined && ts.isIdentifier(node.name)) locals.add(node.name.text);
            if ('body' in node && node.body !== undefined) collectFunctionVarNames(node.body, locals);
        }
        if (ts.isBlock(node) || ts.isSourceFile(node)) {
            for (const statement of node.statements) {
                if (ts.isVariableStatement(statement)) {
                    for (const declaration of statement.declarationList.declarations) collectBindingNames(declaration.name, locals);
                } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) locals.add(statement.name.text);
            }
        }
        if (ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isForStatement(node)) {
            if (node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
                for (const declaration of node.initializer.declarations) collectBindingNames(declaration.name, locals);
            }
        }
        if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) collectBindingNames(node.variableDeclaration.name, locals);
        if (ts.isIdentifier(node) && isReferenceIdentifier(node) && !locals.has(node.text)) {
            if (WORKFLOW_SCRIPT_ROOTS.has(node.text)) {
                if (kind === 'code' && node.text !== 'inputs') throw new WorkflowScriptSyntaxError(`Code steps receive "${node.text}" only through explicit with bindings.`);
                pathRoots.add(node.text);
                const reference = referencePath(node);
                referencePaths.set(JSON.stringify(reference), reference);
            } else if (!BUILTINS.has(node.text) && !WORKFLOW_SCRIPT_HELPER_NAMES.has(node.text) && node.text !== 'locals') {
                throw new WorkflowScriptSyntaxError(`Unknown JavaScript identifier "${node.text}".`);
            }
        }
        if (ts.isIdentifier(node) && node.text === 'steps' && isReferenceIdentifier(node) && !locals.has('steps')) {
            const reference = referencePath(node);
            const id = reference.segments[0];
            if (typeof id !== 'string' || id.length === 0) throw new WorkflowScriptSyntaxError('A steps reference must name a literal step.');
            stepReferences.add(id);
            if (reference.segments[1] === 'sessionRef') sessionSources.add(id);
        }
        ts.forEachChild(node, (child) => { visit(child, locals); });
    }
    visit(root, new Set());
    return {
        stepReferences: [...stepReferences].sort(),
        pathRoots: [...pathRoots].sort(),
        sessionSources: [...sessionSources].sort(),
        referencePaths: [...referencePaths.values()],
    };
}

export type WorkflowScriptReference = Readonly<{root: string; segments: readonly (string | number)[]}>;

export function collectWorkflowScriptReferences(root: ts.Node, kind: 'expression' | 'code' = 'expression'): readonly WorkflowScriptReference[] {
    return analyzeWorkflowScriptAst(root, kind).referencePaths;
}

function referencePath(root: ts.Identifier): WorkflowScriptReference {
    const segments: (string | number)[] = [];
    let node: ts.Node = root;
    for (let parent = parentOf(node); parent !== undefined; parent = parentOf(node)) {
        if (ts.isParenthesizedExpression(parent) && parent.expression === node) {
            node = parent;
            continue;
        }
        if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
            && parent.expression === node && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) break;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node) segments.push(parent.name.text);
        else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
            const text = staticString(parent.argumentExpression);
            if (text !== null) segments.push(text);
            else if (ts.isNumericLiteral(parent.argumentExpression)) segments.push(Number(parent.argumentExpression.text));
            else break;
        } else break;
        node = parent;
    }
    return {root: root.text, segments};
}

function propertyName(name: ts.PropertyName): string | null {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
    return ts.isComputedPropertyName(name) ? staticString(name.expression) : null;
}

function staticString(node: ts.Expression, depth = 0): string | null {
    if (depth > MAX_DEPTH) throw new WorkflowScriptSyntaxError('JavaScript syntax exceeds its complexity limit.');
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return staticString(node.expression, depth + 1);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = staticString(node.left, depth + 1);
        const right = staticString(node.right, depth + 1);
        return left !== null && right !== null ? left + right : null;
    }
    if (ts.isTemplateExpression(node)) {
        let result = node.head.text;
        for (const span of node.templateSpans) {
            const value = staticString(span.expression, depth + 1);
            if (value === null) return null;
            result += value + span.literal.text;
        }
        return result;
    }
    return null;
}

function collectFunctionVarNames(body: ts.Node, locals: Set<string>): void {
    const visit = (node: ts.Node): void => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
        if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
            for (const declaration of node.declarations) collectBindingNames(declaration.name, locals);
        }
        ts.forEachChild(node, visit);
    };
    visit(body);
}

function collectBindingNames(name: ts.BindingName, output: Set<string>): void {
    if (ts.isIdentifier(name)) output.add(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) collectBindingNames(element.name, output);
}

function isReferenceIdentifier(node: ts.Identifier): boolean {
    const parent = parentOf(node);
    if (parent === undefined) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
        || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node) return false;
    if ((ts.isParameter(parent) || ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) && parent.name === node) return false;
    if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent)) && parent.name === node) return false;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
    if ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) return false;
    return true;
}

function parentOf(node: ts.Node): ts.Node | undefined {
    return node.parent;
}

export function findWorkflowExpressionEnd(source: string, start: number): number {
    const remaining = source.length - start;
    if (remaining <= 0) return -1;
    const maximum = Math.min(remaining, MAX_SOURCE_BYTES + 1);
    let length = Math.min(maximum, 256);
    for (;;) {
        const prefix = '`${';
        const text = prefix + source.slice(start, start + length) + '`';
        let file: ts.SourceFile;
        try {
            file = ts.createSourceFile('workflow-template.js', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
        } catch (error) {
            if (error instanceof RangeError) throw new WorkflowScriptSyntaxError('JavaScript template nesting exceeds its complexity limit.');
            throw error;
        }
        let firstSpan: ts.TemplateSpan | undefined;
        const findFirstSpan = (node: ts.Node): void => {
            if (firstSpan !== undefined) return;
            if (ts.isTemplateExpression(node) && node.head.getStart(file) === 0) {
                firstSpan = node.templateSpans[0];
                return;
            }
            ts.forEachChild(node, findFirstSpan);
        };
        findFirstSpan(file);
        if (firstSpan !== undefined) {
            const boundary = firstSpan.literal.getStart(file);
            const offset = boundary - prefix.length;
            if (offset >= 0 && offset < length && source[start + offset] === '}') {
                const diagnostics = (file as ts.SourceFile & {readonly parseDiagnostics: readonly ts.Diagnostic[]}).parseDiagnostics;
                const invalidExpression = diagnostics.find((diagnostic) => (diagnostic.start ?? 0) <= boundary);
                if (invalidExpression === undefined) {
                    if (Buffer.byteLength(source.slice(start, start + offset), 'utf8') > MAX_SOURCE_BYTES) {
                        throw new WorkflowScriptSyntaxError('JavaScript source is too large.');
                    }
                    let nodes = 0;
                    const checkComplexity = (node: ts.Node, depth: number): void => {
                        if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
                            throw new WorkflowScriptSyntaxError('JavaScript template nesting exceeds its complexity limit.');
                        }
                        ts.forEachChild(node, (child) => { checkComplexity(child, depth + 1); });
                    };
                    checkComplexity(firstSpan.expression, 0);
                    return start + offset;
                }
                if (length === remaining) {
                    throw new WorkflowScriptSyntaxError(ts.flattenDiagnosticMessageText(invalidExpression.messageText, '\n'));
                }
            }
        }
        if (length === maximum) {
            if (remaining > MAX_SOURCE_BYTES) throw new WorkflowScriptSyntaxError('JavaScript source is too large.');
            return -1;
        }
        length = Math.min(maximum, length * 2);
    }
}

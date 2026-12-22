import type ts from 'typescript';
import {stableSha256} from './common';
import {materializeWorkflowObjectValue} from './object-materialization';
import {
    executeWorkflowScript,
    executeWorkflowScriptAsync,
    type WorkflowScriptOptions,
} from './workflow-script-runtime';
import {
    analyzeWorkflowScriptAst,
    findWorkflowExpressionEnd,
    parseWorkflowScriptCode,
    parseWorkflowScriptExpression,
} from './workflow-script-syntax';

export const JS_RUNTIME_VERSION = 'quickjs-emscripten@0.32.0';
export type WorkflowExpressionScope = Readonly<Record<string, unknown>>;
export type WorkflowExpressionProgramIdentity = Readonly<{
    graphDigest: string;
    expressionDigest: string;
    zodEnvironmentDigest: string;
    jsRuntimeVersion: string;
}>;
export type WorkflowExpressionAnalysis = Readonly<{
    source: string;
    body: string;
    bodyDigest: string;
    stepReferences: readonly string[];
    pathRoots: readonly string[];
}>;
export class WorkflowExpressionError extends Error {
    constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowExpressionError';
    }
}
const analyses = new Map<string, WorkflowExpressionAnalysis>();
const MAX_CACHED_PROGRAMS = 1024;

export function parseWorkflowExpression(source: string): ts.Expression {
    try {
        const tree = parseWorkflowScriptExpression(unwrapWorkflowExpression(source));
        analyzeWorkflowScriptAst(tree, 'expression');
        return tree;
    } catch (error) {
        throw expressionError(error);
    }
}

export function analyzeWorkflowExpression(source: string): WorkflowExpressionAnalysis {
    const cached = analyses.get(source);
    if (cached !== undefined) return cached;
    try {
        const body = unwrapWorkflowExpression(source);
        const tree = parseWorkflowScriptExpression(body);
        const analysis = Object.freeze({source, body, bodyDigest: stableSha256(body), ...analyzeWorkflowScriptAst(tree, 'expression')});
        if (analyses.size >= MAX_CACHED_PROGRAMS) {
            const first = analyses.keys().next().value;
            if (first !== undefined) analyses.delete(first);
        }
        analyses.set(source, analysis);
        return analysis;
    } catch (error) {
        throw expressionError(error);
    }
}

export function analyzeWorkflowCode(source: string): WorkflowExpressionAnalysis {
    try {
        const tree = parseWorkflowScriptCode(source);
        return Object.freeze({source, body: source, bodyDigest: stableSha256(source), ...analyzeWorkflowScriptAst(tree, 'code')});
    } catch (error) {
        throw expressionError(error);
    }
}

export function evaluateWorkflowExpression(
    source: string,
    scope: WorkflowExpressionScope,
    identity?: WorkflowExpressionProgramIdentity,
): unknown {
    const analysis = analyzeWorkflowExpression(source);
    assertIdentity(analysis, identity);
    try {
        return executeWorkflowScript(analysis.body, sanitizeScope(scope), 'expression');
    } catch (error) {
        throw expressionError(error);
    }
}

export async function evaluateWorkflowExpressionAsync(
    source: string,
    scope: WorkflowExpressionScope,
    identity?: WorkflowExpressionProgramIdentity,
    options?: WorkflowScriptOptions,
): Promise<unknown> {
    const analysis = analyzeWorkflowExpression(source);
    assertIdentity(analysis, identity);
    try {
        return await executeWorkflowScriptAsync(analysis.body, sanitizeScope(scope), 'expression', options);
    } catch (error) {
        throw expressionError(error);
    }
}

export async function evaluateWorkflowCodeAsync(
    source: string,
    inputs: Readonly<Record<string, unknown>>,
    options?: WorkflowScriptOptions,
): Promise<unknown> {
    analyzeWorkflowCode(source);
    try {
        return await executeWorkflowScriptAsync(source, sanitizeScope({inputs}), 'code', options);
    } catch (error) {
        throw expressionError(error);
    }
}

export function collectWorkflowExpressionStepReferences(source: string): ReadonlySet<string> {
    return new Set(analyzeWorkflowExpression(source).stepReferences);
}
export function collectWorkflowExpressionPathRoots(source: string): ReadonlySet<string> {
    return new Set(analyzeWorkflowExpression(source).pathRoots);
}
export function collectWorkflowExpressionSessionSources(source: string): ReadonlySet<string> {
    try {
        return new Set(analyzeWorkflowScriptAst(parseWorkflowExpression(source), 'expression').sessionSources);
    } catch (error) {
        throw expressionError(error);
    }
}

export function sliceWorkflowExpressions(source: string): readonly string[] {
    const expressions: string[] = [];
    let cursor = 0;
    while (cursor < source.length) {
        const start = source.indexOf('${', cursor);
        if (start < 0) break;
        const end = findWorkflowExpressionEnd(source, start + 2);
        if (end < 0) throw new WorkflowExpressionError(`Unterminated workflow expression at offset ${start}.`);
        expressions.push(source.slice(start, end + 1));
        cursor = end + 1;
    }
    return expressions;
}

export function extractWorkflowExpressions(source: string): readonly string[] {
    const expressions = sliceWorkflowExpressions(source);
    for (const expression of expressions) analyzeWorkflowExpression(expression);
    return expressions;
}

export function unwrapWorkflowExpression(source: string): string {
    const trimmed = source.trim();
    if (!trimmed.startsWith('${') || !trimmed.endsWith('}')) {
        throw new WorkflowExpressionError('Workflow expression must be wrapped in ${...}.');
    }
    return trimmed.slice(2, -1);
}

function assertIdentity(analysis: WorkflowExpressionAnalysis, identity?: WorkflowExpressionProgramIdentity): void {
    if (identity !== undefined && (identity.jsRuntimeVersion !== JS_RUNTIME_VERSION || identity.expressionDigest !== analysis.bodyDigest)) {
        throw new WorkflowExpressionError('Persisted JavaScript program does not match its source or runtime version.');
    }
}

function sanitizeScope(scope: WorkflowExpressionScope): WorkflowExpressionScope {
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(scope)) {
        if (value !== undefined) output[key] = materializeWorkflowObjectValue(value, `$[${JSON.stringify(key)}]`);
    }
    return output;
}

function expressionError(error: unknown): WorkflowExpressionError {
    return error instanceof WorkflowExpressionError ? error : new WorkflowExpressionError(
        error instanceof Error ? error.message : String(error), error,
    );
}

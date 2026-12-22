import {z} from 'zod';
import ts from 'typescript';
import {WORKFLOW_SCRIPT_ROOTS, parseWorkflowScriptExpression} from './workflow-script-syntax';
import {isRecord, WorkflowValueSchema} from './common';
import {
    sliceWorkflowExpressions,
    WorkflowExpressionError,
} from './expression';

export const WORKFLOW_LOCALS_ROOT = 'locals';
export const WORKFLOW_LOCAL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/u;

const MAX_WORKFLOW_LOCALS = 64;
const MAX_WORKFLOW_LOCAL_SUBSTITUTIONS = 4_096;

const RESERVED_LOCAL_NAMES: ReadonlySet<string> = new Set([
    ...WORKFLOW_SCRIPT_ROOTS,
    WORKFLOW_LOCALS_ROOT,
]);

export const WorkflowLocalNameSchema = z.string()
    .min(1)
    .max(64)
    .regex(WORKFLOW_LOCAL_NAME_PATTERN, 'must match ^[a-z][a-z0-9_]*$')
    .refine(
        (name) => !RESERVED_LOCAL_NAMES.has(name),
        'must not reuse a reserved expression root',
    );

export const WorkflowLocalsSchema = z.record(
    WorkflowLocalNameSchema,
    WorkflowValueSchema,
).superRefine((locals, context) => {
    const names = Object.keys(locals);
    if (names.length === 0) {
        context.addIssue({
            code: 'custom',
            message: 'locals must declare at least one name',
        });
    }
    if (names.length > MAX_WORKFLOW_LOCALS) {
        context.addIssue({
            code: 'custom',
            message: `locals must not declare more than ${MAX_WORKFLOW_LOCALS} names`,
        });
    }
}).meta({minProperties: 1});

export type WorkflowLocals = z.infer<typeof WorkflowLocalsSchema>;

export class WorkflowLocalsError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowLocalsError';
    }
}

type ExpansionContext = {
    readonly locals: WorkflowLocals;
    readonly stack: string[];
    substitutions: number;
};

/**
 * Substitutes every `${locals.<name>}` reference by the local's own body.
 *
 * The substitution is a macro, not a value: the body is spliced into the use
 * site verbatim, so a local that reads `steps.a.output` contributes the same
 * data edge, the same exact type, and the same positional rejection as if the
 * author had written that read in place. Expansion therefore runs before any
 * schema parse or JavaScript check, and `locals` never reaches the compiled graph.
 *
 * An inline workflow body is its own input/output boundary, so its subtree is
 * left untouched here and expands against its own `locals` when the catalog
 * lowers it.
 */
export function expandWorkflowLocals(
    document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const declared = document[WORKFLOW_LOCALS_ROOT];
    const context: ExpansionContext = {
        locals: declared === undefined ? {} : parseWorkflowLocals(declared),
        stack: [],
        substitutions: 0,
    };
    const expanded: Record<string, unknown> = {...document};
    delete expanded.locals;
    if (document.preflight !== undefined) {
        expanded.preflight = expandValue(document.preflight, context);
    }
    if (document.steps !== undefined) {
        expanded.steps = expandSteps(document.steps, context);
    }
    if (document.returns !== undefined) {
        expanded.returns = expandValue(document.returns, context);
    }
    return expanded;
}

function parseWorkflowLocals(declared: unknown): WorkflowLocals {
    const parsed = WorkflowLocalsSchema.safeParse(declared);
    if (parsed.success) return parsed.data;
    const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'locals'}: ${issue.message}`)
        .join('; ');
    throw new WorkflowLocalsError(`Workflow locals are invalid: ${detail}`);
}

function expandSteps(steps: unknown, context: ExpansionContext): unknown {
    if (!isRecord(steps)) return expandValue(steps, context);
    return mapRecord(steps, (step) =>
        isRecord(step) ? expandStep(step, context) : expandValue(step, context)
    );
}

function expandStep(
    step: Readonly<Record<string, unknown>>,
    context: ExpansionContext,
): unknown {
    return mapRecord(step, (value, key) => {
        if (key === 'outputSchema') return value;
        if (key === 'code') return value;
        if (key === 'workflow') return isRecord(value) ? value : expandValue(value, context);
        if (key === 'forEach' || key === 'repeat') {
            return isRecord(value)
                ? mapRecord(value, (nested, nestedKey) =>
                    nestedKey === 'workflow' && isRecord(nested)
                        ? nested
                        : expandValue(nested, context))
                : expandValue(value, context);
        }
        if (key === 'branch' && isRecord(value)) return expandBranch(value, context);
        return expandValue(value, context);
    });
}

function expandBranch(
    branch: Readonly<Record<string, unknown>>,
    context: ExpansionContext,
): unknown {
    return mapRecord(branch, (value, key) => {
        if (key === 'cases' && Array.isArray(value)) {
            return value.map((branchCase: unknown) =>
                isRecord(branchCase)
                    ? mapRecord(branchCase, (nested, nestedKey) =>
                        nestedKey === 'target'
                            ? expandBranchTarget(nested, context)
                            : expandValue(nested, context))
                    : expandValue(branchCase, context));
        }
        if (key === 'default') return expandBranchTarget(value, context);
        return expandValue(value, context);
    });
}

function expandBranchTarget(target: unknown, context: ExpansionContext): unknown {
    if (!isRecord(target)) return expandValue(target, context);
    return mapRecord(target, (value, key) =>
        key === 'workflow' && isRecord(value) ? value : expandValue(value, context)
    );
}

function expandValue(value: unknown, context: ExpansionContext): unknown {
    if (typeof value === 'string') return expandString(value, context);
    if (Array.isArray(value)) {
        return value.map((nested: unknown) => expandValue(nested, context));
    }
    if (isRecord(value)) return mapRecord(value, (nested) => expandValue(nested, context));
    return value;
}

function expandString(text: string, context: ExpansionContext): unknown {
    let slices: readonly string[];
    try {
        slices = sliceWorkflowExpressions(text);
    } catch (error) {
        // An unterminated `${` is reported by the expression compiler, which
        // knows the field path; expansion has nothing useful to add.
        if (error instanceof WorkflowExpressionError) return text;
        throw error;
    }
    if (slices.length === 0) return text;
    const trimmed = text.trim();
    if (slices.length === 1 && slices[0] === trimmed) {
        const reference = parseLocalReference(trimmed);
        if (reference !== null) {
            if (reference.length === 0) {
                throw new WorkflowLocalsError(
                    `Expression ${JSON.stringify(trimmed)} must name a declared local.`,
                );
            }
            return resolveLocalReference(reference, trimmed, context);
        }
    }
    for (const slice of slices) {
        if (!mentionsLocalsRoot(slice)) continue;
        throw new WorkflowLocalsError(
            `Expression ${JSON.stringify(slice)} may only reference a local as a complete `
            + '"${locals.<name>}" expression. Move the surrounding computation into the '
            + 'local itself.',
        );
    }
    return text;
}

function resolveLocalReference(
    segments: readonly string[],
    source: string,
    context: ExpansionContext,
): unknown {
    const [name, ...path] = segments as [string, ...string[]];
    if (!Object.prototype.hasOwnProperty.call(context.locals, name)) {
        const known = Object.keys(context.locals).sort();
        throw new WorkflowLocalsError(
            `Expression ${JSON.stringify(source)} references unknown local "${name}". `
            + (known.length === 0
                ? 'The workflow declares no locals.'
                : `Declared locals: ${known.join(', ')}.`),
        );
    }
    if (context.stack.includes(name)) {
        throw new WorkflowLocalsError(
            `Workflow local "${name}" is cyclic: ${[...context.stack, name].join(' -> ')}.`,
        );
    }
    context.substitutions += 1;
    if (context.substitutions > MAX_WORKFLOW_LOCAL_SUBSTITUTIONS) {
        throw new WorkflowLocalsError(
            `Workflow locals expand to more than ${MAX_WORKFLOW_LOCAL_SUBSTITUTIONS} `
            + 'substitutions.',
        );
    }
    context.stack.push(name);
    let expanded: unknown;
    try {
        expanded = expandValue(context.locals[name], context);
    } finally {
        context.stack.pop();
    }
    let resolved = expanded;
    const walked: string[] = [name];
    for (const [index, segment] of path.entries()) {
        if (typeof resolved === 'string') {
            const body = wholeExpressionBody(resolved);
            if (body === null) {
                throw new WorkflowLocalsError(
                    `Expression ${JSON.stringify(source)} reads "${segment}" from local `
                    + `"${walked.join('.')}", which is literal text.`,
                );
            }
            return `\${(${body})${path.slice(index).map(readSegment).join('')}}`;
        }
        if (!isRecord(resolved) || !Object.prototype.hasOwnProperty.call(resolved, segment)) {
            throw new WorkflowLocalsError(
                `Expression ${JSON.stringify(source)} reads "${segment}", which local `
                + `"${walked.join('.')}" does not define.`,
            );
        }
        resolved = resolved[segment];
        walked.push(segment);
    }
    return resolved;
}

/**
 * Reading a path into a local whose body is one expression composes a read
 * rather than resolving a tree: the local names a value the compiler has a type
 * for, so `${locals.request.repository}` becomes the parenthesized read the
 * author would otherwise have spelled out, and the JavaScript checker judges it.
 */
function wholeExpressionBody(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed.startsWith('${') || !trimmed.endsWith('}')) return null;
    let slices: readonly string[];
    try {
        slices = sliceWorkflowExpressions(trimmed);
    } catch {
        return null;
    }
    if (slices.length !== 1 || slices[0] !== trimmed) return null;
    return trimmed.slice(2, -1).trim();
}

function readSegment(segment: string): string {
    return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(segment)
        ? `.${segment}`
        : `[${JSON.stringify(segment)}]`;
}

/**
 * The `locals` path a whole-expression reference names, or `null`.
 *
 * Only a static path is a reference. Anything else — a call, an operator, an
 * index by expression — is refused rather than guessed at, because a macro
 * whose body is an object has no meaning inside a larger JavaScript program.
 */
function parseLocalReference(expression: string): readonly string[] | null {
    let node = parseWorkflowScriptExpression(expression.slice(2, -1));
    const segments: string[] = [];
    for (;;) {
        if (ts.isParenthesizedExpression(node)) { node = node.expression; continue; }
        if (ts.isPropertyAccessExpression(node)) {
            segments.unshift(node.name.text);
            node = node.expression;
            continue;
        }
        if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
            segments.unshift(node.argumentExpression.text);
            node = node.expression;
            continue;
        }
        return ts.isIdentifier(node) && node.text === WORKFLOW_LOCALS_ROOT ? segments : null;
    }
}

function mentionsLocalsRoot(expression: string): boolean {
    const root = parseWorkflowScriptExpression(expression.slice(2, -1));
    let found = false;
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === WORKFLOW_LOCALS_ROOT
            && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
            && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) found = true;
        ts.forEachChild(node, visit);
    };
    visit(root);
    return found;
}

function mapRecord(
    record: Readonly<Record<string, unknown>>,
    map: (value: unknown, key: string) => unknown,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(record).map(([key, value]) => [key, map(value, key)]),
    );
}

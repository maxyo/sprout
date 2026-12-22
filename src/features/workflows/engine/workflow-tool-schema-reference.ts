import {isRecord, WorkflowToolIdSchema} from './common';

/**
 * Address form for a Tool's own input or output contract, usable as a `$ref`
 * target inside any inline JSON Schema a workflow declares:
 *
 *   `sprout://tools/<tool_id>/output`
 *   `sprout://tools/<tool_id>/input#/properties/branches`
 *
 * The whole-slot form resolves to the compiled descriptor's exact contract — the
 * same contract a `tool:` step is checked against, referenced rather than
 * copied. A pointer fragment addresses one part of it, and a part can only be
 * materialized, so the addressed sub-schema is required to stand on its own.
 */
export const WORKFLOW_TOOL_SCHEMA_REF_PREFIX = 'sprout://tools/';

const WORKFLOW_TOOL_SCHEMA_REF_PATTERN =
    /^sprout:\/\/tools\/([^/]+)\/(input|output)(#.*|)$/u;

export type WorkflowToolSchemaSlot = 'input' | 'output';

export type WorkflowToolSchemaReference = Readonly<{
    /** The `$ref` exactly as authored. */
    source: string;
    toolId: string;
    slot: WorkflowToolSchemaSlot;
    /** Decoded JSON pointer segments, empty for a whole-contract reference. */
    pointer: readonly string[];
}>;

export class WorkflowToolSchemaReferenceError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowToolSchemaReferenceError';
    }
}

export function isWorkflowToolSchemaReference(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(WORKFLOW_TOOL_SCHEMA_REF_PREFIX);
}

export function parseWorkflowToolSchemaReference(
    reference: string,
): WorkflowToolSchemaReference {
    const matched = WORKFLOW_TOOL_SCHEMA_REF_PATTERN.exec(reference);
    if (matched === null) {
        throw new WorkflowToolSchemaReferenceError(
            `Tool schema reference "${reference}" must be `
            + '"sprout://tools/<tool_id>/input" or "sprout://tools/<tool_id>/output", '
            + 'optionally followed by a "#/properties/<name>" pointer.',
        );
    }
    const [, toolId, slot, fragment] = matched;
    const parsedToolId = WorkflowToolIdSchema.safeParse(toolId);
    if (!parsedToolId.success) {
        throw new WorkflowToolSchemaReferenceError(
            `Tool schema reference "${reference}" does not name a canonical Tool id.`,
        );
    }
    return Object.freeze({
        source: reference,
        toolId: parsedToolId.data,
        slot: slot === 'input' ? 'input' : 'output',
        pointer: parseToolSchemaPointer(fragment, reference),
    });
}

/** Every Tool schema reference an inline JSON Schema carries, in document order. */
export function collectWorkflowToolSchemaReferences(
    schema: unknown,
): readonly WorkflowToolSchemaReference[] {
    const references: WorkflowToolSchemaReference[] = [];
    visitToolSchemaReferences(schema, (reference) => {
        references.push(reference);
    });
    return references;
}

export type WorkflowToolSchemaResolution = Readonly<{
    contractId: string;
    jsonSchema: Readonly<Record<string, unknown>>;
}>;

/**
 * Rewrites every Tool schema reference into what it stands for: a plain
 * `$ref` to the slot's contract id, or — when the reference addresses a part —
 * the addressed sub-schema, materialized in place. The result contains no
 * `sprout://tools/` reference, so every later layer (bundling, Zod synthesis,
 * JavaScript typing, the run's contract closure) sees an ordinary contract graph.
 */
export function resolveWorkflowToolSchemaReferences(
    schema: Readonly<Record<string, unknown>>,
    resolve: (reference: WorkflowToolSchemaReference) => WorkflowToolSchemaResolution,
): Readonly<Record<string, unknown>> {
    const rewrite = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(rewrite);
        if (!isRecord(value)) return value;
        if (isWorkflowToolSchemaReference(value.$ref)) {
            const reference = parseWorkflowToolSchemaReference(value.$ref);
            const resolved = resolve(reference);
            const siblings = Object.entries(value).filter(([key]) => key !== '$ref');
            const replacement = reference.pointer.length === 0
                ? {$ref: resolved.contractId}
                : toolSchemaReferencePart(reference, resolved);
            return {...replacement, ...Object.fromEntries(siblings)};
        }
        return Object.fromEntries(
            Object.entries(value).map(([key, nested]) => [key, rewrite(nested)]),
        );
    };
    const rewritten = rewrite(schema);
    if (!isRecord(rewritten)) {
        throw new WorkflowToolSchemaReferenceError(
            'Resolving Tool schema references did not produce a JSON Schema object.',
        );
    }
    return rewritten;
}

function toolSchemaReferencePart(
    reference: WorkflowToolSchemaReference,
    resolved: WorkflowToolSchemaResolution,
): Readonly<Record<string, unknown>> {
    let current: unknown = resolved.jsonSchema;
    for (const segment of reference.pointer) {
        if (!isRecord(current)) {
            throw new WorkflowToolSchemaReferenceError(
                `Tool schema reference "${reference.source}" does not address a part of `
                + `contract "${resolved.contractId}".`,
            );
        }
        current = current[segment];
    }
    if (!isRecord(current)) {
        throw new WorkflowToolSchemaReferenceError(
            `Tool schema reference "${reference.source}" does not address a part of `
            + `contract "${resolved.contractId}".`,
        );
    }
    assertSelfContainedToolSchemaPart(current, reference, resolved.contractId);
    const part = Object.fromEntries(
        Object.entries(current).filter(([key]) => key !== '$id' && key !== '$schema'),
    );
    return part;
}

/**
 * A part is materialized, not referenced, so it cannot carry a pointer back
 * into the contract it was taken from — nothing downstream would resolve it.
 * Referencing the whole slot is the answer when the part is not standalone.
 */
function assertSelfContainedToolSchemaPart(
    part: Readonly<Record<string, unknown>>,
    reference: WorkflowToolSchemaReference,
    contractId: string,
): void {
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const nested of value) visit(nested);
            return;
        }
        if (!isRecord(value)) return;
        for (const [key, nested] of Object.entries(value)) {
            if (key === '$ref' && typeof nested === 'string' && nested.startsWith('#')) {
                throw new WorkflowToolSchemaReferenceError(
                    `Tool schema reference "${reference.source}" addresses a part of contract `
                    + `"${contractId}" that references the rest of that contract: reference the `
                    + 'whole slot instead.',
                );
            }
            visit(nested);
        }
    };
    visit(part);
}

function visitToolSchemaReferences(
    value: unknown,
    visit: (reference: WorkflowToolSchemaReference) => void,
): void {
    if (Array.isArray(value)) {
        for (const nested of value) visitToolSchemaReferences(nested, visit);
        return;
    }
    if (!isRecord(value)) return;
    for (const [key, nested] of Object.entries(value)) {
        if (key === '$ref' && isWorkflowToolSchemaReference(nested)) {
            visit(parseWorkflowToolSchemaReference(nested));
            continue;
        }
        visitToolSchemaReferences(nested, visit);
    }
}

function parseToolSchemaPointer(
    fragment: string,
    reference: string,
): readonly string[] {
    if (fragment === '' || fragment === '#') return [];
    if (!fragment.startsWith('#/')) {
        throw new WorkflowToolSchemaReferenceError(
            `Tool schema reference "${reference}" must address a part with a `
            + '"#/properties/<name>" pointer.',
        );
    }
    const raw = fragment.slice(2).split('/');
    const segments: string[] = [];
    for (let index = 0; index < raw.length; index += 1) {
        const segment = decodeJsonPointerSegment(raw.at(index), reference);
        if (segment === 'items') {
            segments.push('items');
            continue;
        }
        if (segment !== 'properties') {
            throw new WorkflowToolSchemaReferenceError(
                `Tool schema reference "${reference}" may only address parts through `
                + '"/properties/<name>" and "/items".',
            );
        }
        const name = raw.at(index + 1);
        if (name === undefined || name === '') {
            throw new WorkflowToolSchemaReferenceError(
                `Tool schema reference "${reference}" ends with "/properties" and names no `
                + 'property.',
            );
        }
        segments.push('properties', decodeJsonPointerSegment(name, reference));
        index += 1;
    }
    return segments;
}

function decodeJsonPointerSegment(
    segment: string | undefined,
    reference: string,
): string {
    if (segment === undefined || segment === '') {
        throw new WorkflowToolSchemaReferenceError(
            `Tool schema reference "${reference}" contains an empty pointer segment.`,
        );
    }
    return segment.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

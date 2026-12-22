import {z} from 'zod';

const FORBIDDEN_FIELD_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export const ToolResultFieldsSchema = z.array(
    z.string().trim().min(1).max(256).superRefine((path, context) => {
        const segments = path.split('.');
        if (segments.some((segment) => segment.length === 0)) {
            context.addIssue({
                code: 'custom',
                message: 'Field paths must contain non-empty dot-separated segments.',
            });
        }
        if (segments.some((segment) => FORBIDDEN_FIELD_SEGMENTS.has(segment))) {
            context.addIssue({
                code: 'custom',
                message: 'Field path contains a reserved segment.',
            });
        }
    }),
).min(1).max(64).superRefine((paths, context) => {
    if (new Set(paths).size !== paths.length) {
        context.addIssue({
            code: 'custom',
            message: 'Field paths must be unique.',
        });
    }
}).describe(
    'Optional field projection over the tool result. Use dot-separated paths and * to traverse '
    + 'arrays, for example ["workflows.*.ref", "workflows.*.name"].',
);

type ProjectionNode = {
    terminal: boolean;
    children: Map<string, ProjectionNode>;
};

const OMIT = Symbol('omit-tool-result-field');

export function projectToolResultFields(
    value: unknown,
    fields: readonly string[] | undefined,
): unknown {
    if (fields === undefined) return value;
    const root = projectionNode();
    for (const path of fields) {
        let node = root;
        for (const segment of path.split('.')) {
            const child = node.children.get(segment) ?? projectionNode();
            node.children.set(segment, child);
            node = child;
        }
        node.terminal = true;
    }
    const projected = projectValue(value, root);
    return projected === OMIT ? {} : projected;
}

function projectionNode(): ProjectionNode {
    return {terminal: false, children: new Map()};
}

function projectValue(value: unknown, node: ProjectionNode): unknown {
    if (node.terminal) return value;
    if (Array.isArray(value)) {
        const itemNode = node.children.get('*');
        if (itemNode === undefined) return OMIT;
        return value.map((item) => {
            const projected = projectValue(item, itemNode);
            return projected === OMIT ? null : projected;
        });
    }
    if (value === null || typeof value !== 'object') return OMIT;
    const source = value as Readonly<Record<string, unknown>>;
    const output: Record<string, unknown> = {};
    for (const [key, child] of node.children) {
        if (key === '*' || !Object.prototype.hasOwnProperty.call(source, key)) continue;
        const projected = projectValue(source[key], child);
        if (projected !== OMIT) output[key] = projected;
    }
    return output;
}

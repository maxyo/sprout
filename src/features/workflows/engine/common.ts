import {createHash} from 'node:crypto';
import {z} from 'zod';

export const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const WORKFLOW_ENGINE_VERSION = '5.1.0';
export const WORKFLOW_NAME_PATTERN = /^[a-z][a-z0-9]*(?:[._/-][a-z0-9]+)*$/;
export const WORKFLOW_STEP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
export const WORKFLOW_LITERAL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9_-]+)*$/;
export const WORKFLOW_TOOL_ID_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;

export const Sha256DigestSchema = z.string().regex(SHA256_DIGEST_PATTERN);
export const WorkflowNameSchema = z.string().min(1).max(256).regex(WORKFLOW_NAME_PATTERN);
export const WorkflowStepIdSchema = z.string().regex(WORKFLOW_STEP_ID_PATTERN);
export const WorkflowToolIdSchema = z.string().regex(WORKFLOW_TOOL_ID_PATTERN).max(256);
export const WorkflowLiteralNameSchema = z.string()
    .min(1)
    .max(256)
    .regex(WORKFLOW_LITERAL_NAME_PATTERN)
    .refine((value) => !value.includes('${'), 'must be a literal name');
export const LiteralModelNameSchema = z.string()
    .trim()
    .min(1)
    .max(256)
    .refine((value) => !value.includes('${'), 'must be a literal model name');
export const ContractIdSchema = z.string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/, 'must be an absolute contract identifier')
    .refine((value) => !value.includes('${'), 'must be a literal contract identifier')
    .refine(
        (value) => !/(?:\/v[0-9]+(?:\/|$)|\.v[0-9]+(?:[./]|$))/i.test(value),
        'must not contain a contract version',
    );

export type WorkflowValue =
    | null
    | boolean
    | number
    | string
    | WorkflowValue[]
    | {[key: string]: WorkflowValue};

export const WorkflowValueSchema: z.ZodType<WorkflowValue> = z.lazy(() =>
    z.union([
        z.null(),
        z.boolean(),
        z.number(),
        z.string(),
        z.array(WorkflowValueSchema),
        z.record(z.string().min(1), WorkflowValueSchema),
    ])
);

export const WorkflowExpressionSchema = z.string()
    .trim()
    .min(4)
    .regex(/^\$\{[\s\S]+\}$/, 'must be a complete ${...} expression');

export function stableJson(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new TypeError('Cannot canonicalize a non-finite number.');
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
    if (isRecord(value)) {
        const entries = Object.entries(value)
            .filter(([, nested]) => nested !== undefined)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`);
        return `{${entries.join(',')}}`;
    }
    throw new TypeError(`Cannot canonicalize value of type ${typeof value}.`);
}

export function stableSha256(value: unknown): string {
    const hash = createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
    return `sha256:${hash}`;
}

export function workflowRuntimeStepId(stateScope: string, stepId: string): string {
    if (!stateScope.includes('@') && stateScope.length <= 128) return stepId;
    return `S${createHash('sha256')
        .update(`${stateScope}\u0000${stepId}`, 'utf8')
        .digest('hex')
        .slice(0, 63)}`;
}

export function workflowNestedStateScope(
    parent: string,
    stepId: string,
    itemKey: string,
    workflowName: string,
): string {
    const identity = stableSha256({parent, stepId, itemKey, workflowName}).slice(7, 31);
    return `${workflowName}@${identity}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

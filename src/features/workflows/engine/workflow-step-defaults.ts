import {z} from 'zod';
import {isRecord} from './common';
import {WorkflowLlmSelectionSchema} from './llm-selection';
import {WorkflowSessionSchema} from './workflow-agent-step-config';

export const WORKFLOW_STEP_DEFAULTS_ROOT = 'defaults';

export const WorkflowStepKindSchema = z.enum([
    'code',
    'tool',
    'agent',
    'workflow',
    'branch',
    'forEach',
    'repeat',
    'questionSet',
    'value',
]);

export type WorkflowStepKind = z.infer<typeof WorkflowStepKindSchema>;

const WorkflowReportSelectionSchema = z.enum(['visible', 'internal']);

function declaresAnyField(block: Readonly<Record<string, unknown>>): boolean {
    return Object.values(block).some((value) => value !== undefined);
}

/**
 * Only behaviour is defaultable.
 *
 * Identity (`tool`, `agent`, `workflow`), data (`with`), and admission
 * (`when`, `after`, `assert`, `approval`, `onFailure`) stay on the step: a
 * reader must be able to answer "what does this step do, on what, and under
 * what conditions" from the step alone.
 */
const WorkflowCommonStepDefaultsSchema = z.object({
    report: WorkflowReportSelectionSchema.optional(),
}).strict().refine(declaresAnyField, 'a step-kind default block must set at least one field');

const WorkflowAgentStepDefaultsSchema = z.object({
    report: WorkflowReportSelectionSchema.optional(),
    llm: WorkflowLlmSelectionSchema.optional(),
    session: WorkflowSessionSchema.optional(),
}).strict().refine(declaresAnyField, 'a step-kind default block must set at least one field');

export const WorkflowStepDefaultsSchema = z.object({
    code: WorkflowCommonStepDefaultsSchema.optional(),
    tool: WorkflowCommonStepDefaultsSchema.optional(),
    agent: WorkflowAgentStepDefaultsSchema.optional(),
    workflow: WorkflowCommonStepDefaultsSchema.optional(),
    branch: WorkflowCommonStepDefaultsSchema.optional(),
    forEach: WorkflowCommonStepDefaultsSchema.optional(),
    repeat: WorkflowCommonStepDefaultsSchema.optional(),
    questionSet: WorkflowCommonStepDefaultsSchema.optional(),
    value: WorkflowCommonStepDefaultsSchema.optional(),
}).strict().refine(declaresAnyField, 'defaults must declare at least one step kind');

export type WorkflowStepDefaults = z.infer<typeof WorkflowStepDefaultsSchema>;

export class WorkflowStepDefaultsError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'WorkflowStepDefaultsError';
    }
}

/**
 * Fills each step's omitted behavioural fields from the workflow's `defaults`.
 *
 * The merge happens on the authored document, before parsing, so every rule
 * that judges a step judges the merged step. A default cannot therefore hide
 * anything an explicit value could not hide — `report: internal` reaching an
 * agent step is the same compilation error either way.
 *
 * A local agent's own `defaults` are applied first, so precedence reads
 * explicit step value, then agent, then workflow.
 */
export function applyWorkflowStepDefaults(
    document: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const declared = document[WORKFLOW_STEP_DEFAULTS_ROOT];
    const merged: Record<string, unknown> = {...document};
    delete merged.defaults;
    if (declared === undefined) return merged;
    const defaults = parseWorkflowStepDefaults(declared);
    if (!isRecord(document.steps)) return merged;
    merged.steps = Object.fromEntries(
        Object.entries(document.steps).map(([stepId, step]) => {
            if (!isRecord(step)) return [stepId, step] as const;
            const kind = workflowSourceStepKind(step);
            const block = kind === null ? undefined : defaults[kind];
            if (block === undefined) return [stepId, step] as const;
            const inherited = Object.entries<unknown>(block).filter(([field, value]) =>
                value !== undefined
                && !Object.prototype.hasOwnProperty.call(step, field)
            );
            if (inherited.length === 0) return [stepId, step] as const;
            return [stepId, {...step, ...Object.fromEntries(inherited)}] as const;
        }),
    );
    return merged;
}

export function workflowSourceStepKind(
    step: Readonly<Record<string, unknown>>,
): WorkflowStepKind | null {
    for (const kind of WorkflowStepKindSchema.options) {
        if (kind === 'value') continue;
        if (Object.prototype.hasOwnProperty.call(step, kind)) return kind;
    }
    if (
        Object.prototype.hasOwnProperty.call(step, 'value')
        || Object.prototype.hasOwnProperty.call(step, 'select')
    ) return 'value';
    return null;
}

function parseWorkflowStepDefaults(declared: unknown): WorkflowStepDefaults {
    const parsed = WorkflowStepDefaultsSchema.safeParse(declared);
    if (parsed.success) return parsed.data;
    const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'defaults'}: ${issue.message}`)
        .join('; ');
    throw new WorkflowStepDefaultsError(`Workflow step defaults are invalid: ${detail}`);
}

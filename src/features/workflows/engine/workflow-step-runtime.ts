import {z} from 'zod';

export const WorkflowStepRuntimeSchema = z.object({
    finishedAt: z.iso.datetime({offset: true}).nullable(),
}).strict();

export type WorkflowStepRuntime = z.infer<typeof WorkflowStepRuntimeSchema>;

export const WORKFLOW_STEP_RUNTIME_SCRIPT_FIELDS = {finishedAt: 'string | null'} as const;

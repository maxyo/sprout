import 'reflect-metadata';
import {z} from 'zod';
import {
    WorkflowLiteralNameSchema,
    type WorkflowValue,
} from '../engine/common';

export const WORKFLOW_INPUT_VALIDATOR_METADATA_KEY = Symbol.for(
    '@sprout/workflow-input-validator',
);

export const WorkflowInputValidatorMetadataSchema = z.object({
    name: WorkflowLiteralNameSchema,
}).strict();

export const WorkflowInputValidatorFailureCodeSchema = z.string()
    .trim()
    .min(3)
    .max(128)
    .regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u);

export type WorkflowInputValidatorMetadata =
    z.infer<typeof WorkflowInputValidatorMetadataSchema>;

export type WorkflowInputValidatorFailureCode = `${string}.${string}`;

export type WorkflowInputValidatorHandler = (
    input: WorkflowValue,
) => Promise<WorkflowValue | undefined> | WorkflowValue | undefined;

export class WorkflowInputValidatorFailureError extends Error {
    readonly code: WorkflowInputValidatorFailureCode;

    constructor(
        code: WorkflowInputValidatorFailureCode,
        message: string,
        readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'WorkflowInputValidatorFailureError';
        this.code = WorkflowInputValidatorFailureCodeSchema.parse(
            code,
        ) as WorkflowInputValidatorFailureCode;
    }
}

export class WorkflowInputValidatorUnavailableError extends Error {
    constructor(readonly validatorName: string) {
        super(`Unknown workflow input validator "${validatorName}".`);
        this.name = 'WorkflowInputValidatorUnavailableError';
    }
}

export function WorkflowInputValidator(
    metadata: WorkflowInputValidatorMetadata,
): MethodDecorator {
    const parsed = WorkflowInputValidatorMetadataSchema.parse(metadata);
    return (target, propertyKey) => {
        Reflect.defineMetadata(
            WORKFLOW_INPUT_VALIDATOR_METADATA_KEY,
            parsed,
            target,
            propertyKey,
        );
    };
}

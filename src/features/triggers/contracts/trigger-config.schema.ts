import {z} from 'zod';
import {WorkflowCredentialsSchema, type WorkflowCredentialSelection} from '../../identity/auth/team-credential.types';
import {IntegrationProviderIdSchema, type IntegrationProviderId} from '@sprout/sdk';
import {validateTriggerRegex} from './trigger-regex';

export type TriggerOwner = {
    teamId?: string;
    userId: string;
};

export type TriggerWorkflowRef = {
    name: string;
};

export type TriggerInputMappingValue =
    | {path: string}
    | {literal: unknown}
    | {template: string};

export type TriggerFilter =
    | {path: string; op: 'exists'}
    | {path: string; op: 'equals'; value: unknown}
    | {path: string; op: 'notEquals'; value: unknown}
    | {path: string; op: 'contains'; value: string | number | boolean}
    | {path: string; op: 'matches'; pattern: string};

export type TriggerRetryPolicy = {
    maxAttempts: number;
    backoffMs: number;
    retryOn: Array<'dispatch_error' | 'workflow_error'>;
};

export type TriggerConfig = {
    id: string;
    type: string;
    provider: IntegrationProviderId;
    owner: TriggerOwner;
    enabled: boolean;
    workflow: TriggerWorkflowRef;
    inputMapping: Record<string, TriggerInputMappingValue>;
    filters: TriggerFilter[];
    retryPolicy: TriggerRetryPolicy;
    credentials?: WorkflowCredentialSelection;
    dryRun: boolean;
    audit: {
        includeMappedInputs: boolean;
        includeFilterResults: boolean;
    };
    metadata: Record<string, string | number | boolean | null>;
};

export const TriggerIdSchema = z.string().min(1).max(120).regex(/^[a-zA-Z0-9._:-]+$/);
export const TriggerTypeSchema = z.string().min(1).max(80).regex(/^[a-z][a-z0-9._:-]*$/);
export const TriggerProviderSchema = IntegrationProviderIdSchema;
export const TriggerPathSchema = z.string().min(1).max(240).regex(/^(?:[a-zA-Z0-9_.-]|\[|\])+$/u);
const TriggerEventPathSchema = TriggerPathSchema.refine((path) => !isSensitiveEventPath(path), {
    message: 'trigger paths cannot read headers or auth',
});

export const TriggerOwnerSchema = z.object({
    teamId: z.string().min(1).max(120).optional(),
    userId: z.string().min(1).max(180),
}).strict();

export const TriggerWorkflowRefSchema = z.object({
    name: z.string().min(1).max(120),
}).strict();

export const TriggerInputMappingValueSchema = z.union([
    z.object({path: TriggerEventPathSchema}).strict(),
    z.object({literal: z.unknown()}).strict(),
    z.object({template: z.string().min(1).max(1000).refine((template) => !containsSensitiveEventPath(template), {
        message: 'trigger templates cannot read headers or auth',
    })}).strict(),
]);

export const TriggerFilterSchema = z.discriminatedUnion('op', [
    z.object({path: TriggerEventPathSchema, op: z.literal('exists')}).strict(),
    z.object({path: TriggerEventPathSchema, op: z.literal('equals'), value: z.unknown()}).strict(),
    z.object({path: TriggerEventPathSchema, op: z.literal('notEquals'), value: z.unknown()}).strict(),
    z.object({path: TriggerEventPathSchema, op: z.literal('contains'), value: z.union([z.string(), z.number(), z.boolean()])}).strict(),
    z.object({
        path: TriggerEventPathSchema,
        op: z.literal('matches'),
        pattern: z.string().min(1).max(500).superRefine((pattern, context) => {
            try {
                validateTriggerRegex(pattern);
            } catch (error) {
                context.addIssue({
                    code: 'custom',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }),
    }).strict(),
]);

export const TriggerRetryPolicySchema = z.object({
    maxAttempts: z.number().int().min(1).max(10).default(1),
    backoffMs: z.number().int().min(0).max(60_000).default(0),
    retryOn: z.array(z.enum(['dispatch_error', 'workflow_error'])).default(['dispatch_error', 'workflow_error']),
}).strict();

export const TriggerConfigSchema = z.object({
    id: TriggerIdSchema,
    type: TriggerTypeSchema,
    provider: TriggerProviderSchema,
    owner: TriggerOwnerSchema,
    enabled: z.boolean().default(true),
    workflow: TriggerWorkflowRefSchema,
    inputMapping: z.record(z.string().min(1).max(120), TriggerInputMappingValueSchema).default({}),
    filters: z.array(TriggerFilterSchema).default([]),
    retryPolicy: TriggerRetryPolicySchema.default({maxAttempts: 1, backoffMs: 0, retryOn: ['dispatch_error', 'workflow_error']}),
    credentials: WorkflowCredentialsSchema.optional(),
    dryRun: z.boolean().default(false),
    audit: z.object({
        includeMappedInputs: z.boolean().default(true),
        includeFilterResults: z.boolean().default(true),
    }).strict().default({includeMappedInputs: true, includeFilterResults: true}),
    metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
}).strict();

export function parseTriggerConfig(input: unknown): TriggerConfig {
    return TriggerConfigSchema.parse(input) as TriggerConfig;
}

function isSensitiveEventPath(path: string): boolean {
    return /^(?:headers|auth)(?:\.|\[|$)/u.test(path);
}

function containsSensitiveEventPath(template: string): boolean {
    return /\$\{\s*(?:headers|auth)(?:\.|\[|$)/u.test(template);
}

import {z} from 'zod';

export const ApprovalOriginKindSchema = z.enum(['workflow', 'agent', 'delegate', 'mcp', 'schedule', 'trigger']);
export const ApprovalLevelSchema = z.enum(['normal', 'critical']);

export const ApprovalActorSchema = z.object({
    userId: z.string().min(1).max(256).optional(),
    externalUserId: z.string().min(1).max(256).optional(),
    channel: z.enum(['slack', 'telegram']).optional(),
    teamId: z.string().min(1).max(256).optional(),
    roles: z.array(z.string().min(1).max(128)).max(32).default([]),
}).strict();

export const ApprovalRequesterConstraintsSchema = ApprovalActorSchema;

export const ApprovalApproverConstraintsSchema = z.object({
    userIds: z.array(z.string().min(1).max(256)).max(64).default([]),
    externalUserIds: z.array(z.string().min(1).max(256)).max(64).default([]),
    channels: z.array(z.enum(['slack', 'telegram'])).max(2).default([]),
    teamIds: z.array(z.string().min(1).max(256)).max(64).default([]),
    roles: z.array(z.string().min(1).max(128)).max(32).default([]),
    requireRequesterMatch: z.boolean().default(false),
}).strict();

export const ApprovalSubjectSchema = z.object({
    kind: z.string().min(1).max(128),
    key: z.string().min(1).max(512),
    actionName: z.string().min(1).max(256),
    args: z.unknown(),
    capabilityDigest: z.string().min(1).max(128),
    policyDigest: z.string().min(1).max(128),
    rootWorkflowRunId: z.string().min(1).max(128).nullable().default(null),
    workflowRunId: z.string().min(1).max(128).nullable().default(null),
    workflowName: z.string().min(1).max(256).nullable().default(null),
    agentRunId: z.string().min(1).max(128).nullable().default(null),
    definitionRevision: z.string().min(1).max(256).nullable().default(null),
    stepId: z.string().min(1).max(256).nullable().default(null),
    stepPath: z.array(z.string().min(1).max(256)).max(64).default([]),
    executionEpoch: z.number().int().min(0).nullable().optional(),
    executionPhase: z.enum(['source', 'recovery_supervisor', 'recovery_replay', 'recovery_continuation', 'recovery_verification']).optional(),
    leaseToken: z.string().min(1).max(256).nullable().optional(),
    executableDigest: z.string().min(1).max(128).nullable().optional(),
    inputDigest: z.string().min(1).max(128).nullable().optional(),
}).strict();

export type ApprovalOriginKind = z.infer<typeof ApprovalOriginKindSchema>;
export type ApprovalSubject = z.input<typeof ApprovalSubjectSchema>;
export type ResolvedApprovalSubject = z.infer<typeof ApprovalSubjectSchema>;
export type ApprovalActor = z.input<typeof ApprovalActorSchema>;
export type ApprovalRequesterConstraints = z.input<typeof ApprovalRequesterConstraintsSchema>;
export type ApprovalApproverConstraints = z.input<typeof ApprovalApproverConstraintsSchema>;
export type ResolvedApprovalActor = z.infer<typeof ApprovalActorSchema>;
export type ResolvedApprovalRequesterConstraints = z.infer<typeof ApprovalRequesterConstraintsSchema>;
export type ResolvedApprovalApproverConstraints = z.infer<typeof ApprovalApproverConstraintsSchema>;

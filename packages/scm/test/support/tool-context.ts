import {
    type SproutHostCapabilityRequest,
    type SproutIntegrationInvocation,
    type SproutMutationToolContext,
    type SproutWorkflowToolContext,
} from '@sprout/sdk';

type WorkflowToolContextOptions = Readonly<{
    workflowName?: string;
    runId?: string;
    stepId?: string;
    runStartedAt?: string | null;
    invoke?: (request: SproutHostCapabilityRequest) => Promise<unknown>;
    integration?: SproutIntegrationInvocation;
}>;

export function workflowToolContext(
    options: WorkflowToolContextOptions = {},
): SproutWorkflowToolContext {
    const runId = options.runId ?? '11111111-1111-4111-8111-111111111111';
    const stepId = options.stepId ?? 'tool-step';
    const workflow = {
        name: options.workflowName ?? 'test-workflow',
        catalogSnapshotId: 'snapshot-1',
        stepAttemptId: '1',
        runStartedAt: options.runStartedAt === undefined
            ? '2026-08-03T10:00:00.000Z'
            : options.runStartedAt,
    };
    return {
        origin: {kind: 'workflow', runId, stepId, workflow},
        signal: new AbortController().signal,
        host: {
            invoke: options.invoke ?? (async () => {
                throw new Error('The test Tool must not invoke host capabilities.');
            }),
        },
        package: {
            name: '@sprout/scm',
            version: '1.0.0',
            configRevision: 'test',
        },
        caller: {},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/scm',
            version: '1.0.0',
            artifactDigest: `sha256:${'a'.repeat(64)}`,
            configRevision: 'test',
        },
        ...(options.integration === undefined
            ? {}
            : {integration: options.integration}),
    };
}

export function mutationToolContext(
    options: WorkflowToolContextOptions & Readonly<{
        idempotencyKey: string;
        approvalLevel?: 'none' | 'normal' | 'critical';
    }>,
): SproutMutationToolContext {
    return {
        ...workflowToolContext(options),
        action: {
            idempotencyKey: options.idempotencyKey,
            actionSetId: '22222222-2222-4222-8222-222222222222',
            actionId: 'invoke',
            approvalLevel: options.approvalLevel ?? 'normal',
        },
    };
}

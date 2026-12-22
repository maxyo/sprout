import {TextDecoder} from 'node:util';
import {Injectable, Optional, type OnModuleInit} from '@nestjs/common';
import {deliveredReferences, MemoryHistoryService} from '../../../memory/history/memory-history.service';
import type {McpToolContext} from '@sprout/sdk';
import type {McpToolDefinition} from '../../../mcp/contracts/mcp-tool.types';
import {ToolRegistryService} from '../../../mcp/tools/tool-registry.service';
import {userContext} from '../../../identity/auth/user-context';
import {stableJson, WorkflowValueSchema} from '../common';
import {
    assertWorkflowEngineToolVisibleToWorkflow,
    resolveWorkflowEngineTool,
    type WorkflowEngineToolRuntime,
} from '../../catalog/workflow-engine-tool-catalog';
import {materializePackageZodSchema} from '../../catalog/package-schema-materialization';
import {
    WorkflowActionInspectionSchema,
    type WorkflowActionInspection,
} from './action-contracts';
import {
    WorkflowActionAdapterRegistry,
    type HostMutationToolDelegate,
    type WorkflowActionAdapter,
    type WorkflowActionAdapterContext,
} from './workflow-action-adapter';
import type {WorkflowActionAdapterAdmission} from '../action-admission';

const UTF8 = new TextDecoder('utf-8', {fatal: true});

@Injectable()
export class HostMutationToolAdapterService implements HostMutationToolDelegate, OnModuleInit {
    constructor(
        private readonly tools: ToolRegistryService,
        private readonly adapters: WorkflowActionAdapterRegistry,
        @Optional() private readonly memoryHistory?: MemoryHistoryService,
    ) {}

    onModuleInit(): void {
        this.adapters.setHostToolDelegate(this);
    }

    mutationToolNames(): readonly string[] {
        return this.tools.listAllNames().filter((name) => {
            const definition = this.tools.byName(name);
            return definition?.packageRuntime === undefined
                && definition?.effect === 'mutation'
                && definition.surfaces?.includes('workflow') === true
                && resolveWorkflowEngineTool(name)?.descriptor.effect === 'mutation';
        });
    }

    mutationToolAdmission(operation: string): WorkflowActionAdapterAdmission | undefined {
        const definition = this.hostMutationTool(operation);
        if (definition === undefined) return undefined;
        const runtime = assertExactHostMutationToolDefinition(definition, operation);
        return mutationAdmission(runtime, operation);
    }

    mutationToolAdapter(operation: string): WorkflowActionAdapter {
        const definition = this.hostMutationTool(operation);
        if (definition === undefined) {
            throw new Error(`Host mutation Tool "${operation}" is not registered.`);
        }
        const runtime = assertExactHostMutationToolDefinition(definition, operation);
        return {
            operation,
            admission: mutationAdmission(runtime, operation),
            inspect: (context) => this.inspect(context, definition),
            dispatch: (context) => this.dispatch(context, definition),
        };
    }

    private hostMutationTool(operation: string): McpToolDefinition | undefined {
        const definition = this.tools.byName(operation);
        if (
            definition?.packageRuntime !== undefined
            || definition?.effect !== 'mutation'
            || definition.surfaces?.includes('workflow') !== true
        ) return undefined;
        return definition;
    }

    private inspect(
        context: WorkflowActionAdapterContext,
        definition: McpToolDefinition,
    ): Promise<WorkflowActionInspection> {
        assertExactHostMutationToolDefinition(
            definition,
            context.operation,
            context.workflowName,
        );
        const request = parseCanonicalRequest(definition, context);
        if (context.phase === 'before_dispatch') {
            return Promise.resolve(WorkflowActionInspectionSchema.parse({
                decision: 'dispatch',
                evidence: {hostToolRequest: WorkflowValueSchema.parse(request)},
                authoritativeLookup: null,
                pollAfterMs: null,
            }));
        }
        return Promise.resolve(WorkflowActionInspectionSchema.parse({
            decision: 'ambiguous',
            evidence: {
                reason: 'host_tool_mutation_outcome_uncertain',
                operation: definition.name,
            },
            authoritativeLookup: null,
            pollAfterMs: null,
        }));
    }

    private async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
        definition: McpToolDefinition,
    ): Promise<WorkflowActionInspection> {
        assertExactHostMutationToolDefinition(
            definition,
            context.operation,
            context.workflowName,
        );
        const request = parseCanonicalRequest(definition, context);
        const toolContext = workflowActionToolContext(context);
        const output = await userContext.run({
            userId: context.principal.userId,
            workflowName: context.workflowName,
        }, () => definition.handler(request, toolContext));
        if (definition.output === undefined) {
            throw new Error(`Host mutation Tool "${definition.name}" has no output schema.`);
        }
        const parsedOutput = WorkflowValueSchema.parse(definition.output.parse(output));
        if (definition.name.startsWith('memory_')) {
            await this.memoryHistory?.recordDelivery(toolContext, parsedOutput, deliveredReferences(parsedOutput),
                `workflow-action:${context.actionSetId}:${context.actionId}:${context.requestDigest}`, 'workflow_step');
        }
        return WorkflowActionInspectionSchema.parse({
            decision: 'applied',
            evidence: parsedOutput,
            authoritativeLookup: null,
            pollAfterMs: null,
        });
    }
}

export function assertExactHostMutationToolDefinition(
    definition: McpToolDefinition,
    operation: string,
    workflowName?: string,
): WorkflowEngineToolRuntime {
    const runtime = resolveWorkflowEngineTool(operation);
    if (
        runtime === null
        || runtime.descriptor.effect !== 'mutation'
        || definition.packageRuntime !== undefined
        || definition.effect !== 'mutation'
        || definition.surfaces?.includes('workflow') !== true
    ) {
        throw new Error(
            `Host mutation Tool "${operation}" has no canonical workflow descriptor.`,
        );
    }
    const requiredIntegrations = [...(
        definition.requiredIntegrations
        ?? (definition.requiredIntegration === undefined
            ? []
            : [definition.requiredIntegration])
    )].sort();
    const input = materializePackageZodSchema(
        definition.parameters,
        runtime.input.contractId,
        'input',
    );
    const output = definition.output === undefined
        ? null
        : materializePackageZodSchema(
            definition.output,
            runtime.output.contractId,
            'output',
        );
    if (
        definition.name !== operation
        || definition.name !== runtime.descriptor.id
        || definition.description !== runtime.descriptor.description
        || definition.idempotent !== runtime.descriptor.idempotent
        || definition.inputContractId !== runtime.input.contractId
        || definition.outputContractId !== runtime.output.contractId
        || stableJson([...(definition.surfaces ?? [])].sort())
            !== stableJson([...runtime.descriptor.surfaces].sort())
        || (definition.approvalFloor ?? null) !== runtime.descriptor.approvalFloor
        || stableJson(requiredIntegrations)
            !== stableJson([...runtime.descriptor.integrationIds].sort())
        || stableJson(definition.visibility ?? null)
            !== stableJson(runtime.descriptor.visibility)
        || stableJson(definition.redaction ?? null)
            !== stableJson(runtime.descriptor.redaction)
        || stableJson(definition.annotations ?? null)
            !== stableJson(runtime.descriptor.annotations)
        || input.schemaDigest !== runtime.input.schemaDigest
        || output?.schemaDigest !== runtime.output.schemaDigest
    ) {
        throw new Error(
            `Host mutation Tool "${definition.name}" does not match its canonical `
            + 'workflow descriptor.',
        );
    }
    if (workflowName !== undefined) {
        assertWorkflowEngineToolVisibleToWorkflow(runtime, workflowName);
    }
    return runtime;
}

function mutationAdmission(
    runtime: WorkflowEngineToolRuntime,
    operation: string,
): WorkflowActionAdapterAdmission {
    if (runtime.admission === null) {
        throw new Error(`Mutation Tool "${operation}" has no durable admission.`);
    }
    return runtime.admission;
}

function parseCanonicalRequest(
    definition: McpToolDefinition,
    context: Pick<WorkflowActionAdapterContext, 'requestBytes' | 'operation'>,
): unknown {
    const decoded = UTF8.decode(context.requestBytes);
    const parsed = definition.parameters.parse(JSON.parse(decoded) as unknown);
    if (decoded !== stableJson(parsed)) {
        throw new TypeError(`Host mutation Tool "${context.operation}" request is not canonical.`);
    }
    return parsed;
}

export function workflowActionToolContext(
    context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
): McpToolContext {
    return {
        origin: {
            kind: 'workflow',
            workflowName: context.workflowName,
            runId: context.workflowRunId,
            stepId: context.stepId,
        },
        signal: context.signal,
        userId: context.principal.userId,
        ...(context.principal.teamId === null ? {} : {teamId: context.principal.teamId}),
        workflowName: context.workflowName,
        workflowRun: {
            id: context.workflowRunId,
            rootWorkflowRunId: context.rootWorkflowRunId,
            workflowName: context.workflowName,
            nodeId: context.stepId,
            executionEpoch: context.executionEpoch,
            leaseToken: context.leaseToken,
            catalogSnapshotId: context.catalogSnapshotId,
            ...(context.stepAttemptId === null
                ? {}
                : {stepAttemptId: context.stepAttemptId}),
        },
        scopeId: `workflow:${context.workflowRunId}:${context.stepId}`,
        scopeSource: 'workflow',
        actionInstanceId: context.actionId,
        idempotencyKey: `${context.actionSetId}:${context.actionId}:${context.requestDigest}`,
    };
}

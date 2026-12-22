import {
    canonicalToolIntegrationIds,
    MUTATION_REPORT_CONTRACT_ID,
    MutationReportSchema,
    type IntegrationProviderId,
    type McpToolAnnotations,
    type McpToolVisibility,
    type ToolMetadata,
    type ToolRedaction,
} from '@sprout/sdk';
import {z, type ZodType} from 'zod';
import {
    MEMORY_RECALL_TOOL_METADATA,
    MEMORY_REMEMBER_TOOL_METADATA,
} from '../../memory/memory-tool-contracts';
import type {WorkflowActionAdapterAdmission} from '../engine/action-admission';
import {
    assertToolWorkflowVisibility,
} from '../../mcp/tools/tool-surfaces';
import {stableSha256} from '../engine/common';
import type {WorkflowResolvedToolDescriptor} from '../engine/compiler';
import {WorkflowToolIdSchema} from '../engine/dsl';
import {
    WORKFLOW_DIALOG_STATE_CONTRACT_ID,
    WORKFLOW_DIALOG_TURN_CONTRACT_ID,
    WorkflowDialogStateSchema,
    WorkflowDialogTurnSchema,
} from '../engine/workflow-dialog';
import {
    STORAGE_INSPECT_WORKSPACE_TOOL_METADATA,
    STORAGE_MUTATION_TOOL_METADATA,
    STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA,
} from '../tools/storage-workflow-tool-metadata';
import {
    materializePackageZodSchema,
    validateMaterializedPackageSchema,
    type MaterializedPackageSchema,
    type PackageSchemaIo,
} from './package-schema-materialization';

export const WorkflowEngineContractArtifactSchema = z.object({
    contractId: z.string().trim().min(1).max(2_048),
    schemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    effectiveSchemaId: z.string().trim().min(1).max(4_096),
    jsonSchema: z.record(z.string(), z.unknown()),
}).strict().superRefine((artifact, context) => {
    if (
        artifact.jsonSchema.$id !== artifact.contractId
        || stableSha256(artifact.jsonSchema) !== artifact.schemaDigest
        || artifact.effectiveSchemaId
            !== `${artifact.contractId}#sha256=${artifact.schemaDigest.slice('sha256:'.length)}`
    ) {
        context.addIssue({
            code: 'custom',
            message: 'must match the exact engine-owned contract schema identity',
        });
    }
});

export type WorkflowEngineContractArtifact = z.infer<
    typeof WorkflowEngineContractArtifactSchema
>;

type CanonicalWorkflowToolMetadata = Readonly<ToolMetadata & {
    name: string;
    description: string;
    input: ZodType;
    inputContractId: string;
    output: ZodType;
    outputContractId: string;
    effect: 'read' | 'mutation';
    idempotent: boolean;
    surfaces: readonly ('agent' | 'workflow')[];
}>;

export const MEMORY_RECALL_TOOL = MEMORY_RECALL_TOOL_METADATA.name;
export const MEMORY_REMEMBER_TOOL = MEMORY_REMEMBER_TOOL_METADATA.name;
export const STORAGE_INSPECT_WORKSPACE_TOOL = STORAGE_INSPECT_WORKSPACE_TOOL_METADATA.name;
export const STORAGE_READ_WORKSPACE_DIFF_TOOL =
    STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA.name;

export type WorkflowEngineToolRuntime = Readonly<{
    descriptor: Readonly<{
        id: string;
        description: string;
        effect: 'read' | 'mutation';
        idempotent: boolean;
        surfaces: readonly ('agent' | 'workflow')[];
        approvalFloor: 'none' | 'normal' | 'critical' | null;
        integrationIds: readonly IntegrationProviderId[];
        visibility: McpToolVisibility | null;
        redaction: ToolRedaction | null;
        annotations: McpToolAnnotations | null;
        descriptorDigest: string;
    }>;
    input: MaterializedPackageSchema;
    output: MaterializedPackageSchema;
    admission: WorkflowActionAdapterAdmission | null;
}>;

function materialize(
    schema: ZodType,
    contractId: string,
    io: PackageSchemaIo,
): MaterializedPackageSchema {
    return materializePackageZodSchema(schema, contractId, io);
}

function canonicalVisibility(
    value: McpToolVisibility | undefined,
    toolId: string,
): McpToolVisibility | null {
    if (value === undefined) return null;
    assertToolWorkflowVisibility(value, undefined, toolId);
    return {
        ...value,
        ...(value.channels === undefined ? {} : {channels: [...value.channels].sort()}),
        ...(value.allowedAgents === undefined
            ? {}
            : {allowedAgents: [...value.allowedAgents].sort()}),
        ...(value.allowedUsers === undefined
            ? {}
            : {allowedUsers: [...value.allowedUsers].sort()}),
        ...(value.allowedWorkflows === undefined
            ? {}
            : {allowedWorkflows: [...value.allowedWorkflows].sort()}),
    };
}

function canonicalRedaction(value: ToolRedaction | undefined): ToolRedaction | null {
    if (value === undefined) return null;
    return {
        ...(value.input === undefined ? {} : {input: [...value.input]}),
        ...(value.output === undefined ? {} : {output: [...value.output]}),
    };
}

function toolRuntime(metadata: CanonicalWorkflowToolMetadata): WorkflowEngineToolRuntime {
    const id = WorkflowToolIdSchema.parse(metadata.name);
    const input = materialize(metadata.input, metadata.inputContractId, 'input');
    const output = materialize(metadata.output, metadata.outputContractId, 'output');
    const integrationIds = [...(canonicalToolIntegrationIds(metadata) ?? [])];
    const approvalFloor: 'none' | 'normal' | 'critical' | null =
        metadata.effect === 'read' ? null : requireMutationApproval(metadata);
    const visibility = canonicalVisibility(metadata.visibility, id);
    const redaction = canonicalRedaction(metadata.redaction);
    const annotations = metadata.annotations === undefined ? null : {...metadata.annotations};
    const descriptorDigest = stableSha256({
        kind: 'tool',
        id,
        description: metadata.description,
        effect: metadata.effect,
        idempotent: metadata.idempotent,
        surfaces: [...metadata.surfaces].sort(),
        approvalFloor: approvalFloor ?? null,
        integrationIds,
        visibility,
        redaction,
        annotations,
        input: {contractId: input.contractId, schemaDigest: input.schemaDigest},
        output: {contractId: output.contractId, schemaDigest: output.schemaDigest},
    });
    const descriptor = Object.freeze({
        id,
        description: metadata.description,
        effect: metadata.effect,
        idempotent: metadata.idempotent,
        surfaces: Object.freeze([...metadata.surfaces]),
        approvalFloor: approvalFloor ?? null,
        integrationIds: Object.freeze(integrationIds),
        visibility: visibility === null ? null : Object.freeze(visibility),
        redaction: redaction === null ? null : Object.freeze(redaction),
        annotations: annotations === null ? null : Object.freeze(annotations),
        descriptorDigest,
    });
    const admission = metadata.effect === 'read'
        ? null
        : Object.freeze({
            capabilityDigest: descriptorDigest,
            requiredIntegrations: [...integrationIds],
            requiredApproval: requireMutationApproval(metadata),
            requestBindingRef: null,
            hostToolBinding: Object.freeze({
                kind: 'host_tool' as const,
                id,
                descriptorDigest,
            }),
        });
    return Object.freeze({descriptor, input, output, admission});
}

function requireMutationApproval(
    metadata: CanonicalWorkflowToolMetadata,
): 'none' | 'normal' | 'critical' {
    if (metadata.approvalFloor === undefined) {
        throw new TypeError(`Mutation Tool "${metadata.name}" must declare an approval floor.`);
    }
    return metadata.approvalFloor;
}

const WORKFLOW_ENGINE_TOOL_METADATA: readonly CanonicalWorkflowToolMetadata[] =
    Object.freeze([
        MEMORY_RECALL_TOOL_METADATA,
        MEMORY_REMEMBER_TOOL_METADATA,
        STORAGE_INSPECT_WORKSPACE_TOOL_METADATA,
        STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA,
        ...Object.values(STORAGE_MUTATION_TOOL_METADATA),
    ]);

export const WORKFLOW_ENGINE_TOOLS: readonly WorkflowEngineToolRuntime[] = Object.freeze(
    WORKFLOW_ENGINE_TOOL_METADATA.map(toolRuntime)
        .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id)),
);

const WORKFLOW_ENGINE_TOOL_MAP = new Map(
    WORKFLOW_ENGINE_TOOLS.map((runtime) => [runtime.descriptor.id, runtime]),
);

export function resolveWorkflowEngineTool(id: string): WorkflowEngineToolRuntime | null {
    return WORKFLOW_ENGINE_TOOL_MAP.get(id) ?? null;
}

export function resolveWorkflowEngineToolCompilationDescriptor(
    id: string,
    workflowName: string,
): WorkflowResolvedToolDescriptor | undefined {
    const runtime = resolveWorkflowEngineTool(id);
    if (runtime === null) return undefined;
    assertWorkflowEngineToolVisibleToWorkflow(runtime, workflowName);
    const identity = (schema: MaterializedPackageSchema) => ({
        contractId: schema.contractId,
        schemaDigest: schema.schemaDigest,
        effectiveSchemaId: schema.effectiveSchemaId,
    });
    return {
        effect: runtime.descriptor.effect,
        idempotent: runtime.descriptor.idempotent,
        surfaces: runtime.descriptor.surfaces,
        integrationIds: runtime.descriptor.integrationIds,
        descriptorDigest: runtime.descriptor.descriptorDigest,
        requiredApproval: runtime.descriptor.approvalFloor,
        packageRuntimeBinding: null,
        input: identity(runtime.input),
        inspection: null,
        output: identity(runtime.output),
    };
}

export function assertWorkflowEngineToolVisibleToWorkflow(
    runtime: WorkflowEngineToolRuntime,
    workflowName: string,
): void {
    assertToolWorkflowVisibility(
        runtime.descriptor.visibility,
        workflowName,
        runtime.descriptor.id,
    );
}

export const WORKFLOW_ENGINE_ZOD_SCHEMAS = Object.freeze(
    WORKFLOW_ENGINE_TOOL_METADATA.flatMap((metadata) => {
        const runtime = resolveWorkflowEngineTool(metadata.name);
        if (runtime === null) {
            throw new TypeError(`Workflow engine Tool "${metadata.name}" is unavailable.`);
        }
        return [
            {identity: runtime.input, schema: metadata.input},
            {identity: runtime.output, schema: metadata.output},
        ];
    }),
);

/**
 * Engine-owned contracts that belong to no Tool. `mutation-report` describes
 * the `steps.<id>.report` projection, so a workflow can declare it as a step
 * output contract, or extend it with domain reason codes, without restating
 * the shape the engine already guarantees. `dialog-turn` and `dialog-state`
 * type the turn agent and the accumulator of a lowered `dialog` step.
 */
export const WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS = Object.freeze([
    {
        identity: materialize(
            MutationReportSchema,
            MUTATION_REPORT_CONTRACT_ID,
            'output',
        ),
        schema: MutationReportSchema as ZodType,
    },
    {
        identity: materialize(
            WorkflowDialogTurnSchema,
            WORKFLOW_DIALOG_TURN_CONTRACT_ID,
            'output',
        ),
        schema: WorkflowDialogTurnSchema as ZodType,
    },
    {
        identity: materialize(
            WorkflowDialogStateSchema,
            WORKFLOW_DIALOG_STATE_CONTRACT_ID,
            'output',
        ),
        schema: WorkflowDialogStateSchema as ZodType,
    },
]);

const WORKFLOW_ENGINE_SCHEMAS = Object.freeze([
    ...WORKFLOW_ENGINE_TOOLS.flatMap(({input, output}) => [input, output]),
    ...WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS.map(({identity}) => identity),
]);
const WORKFLOW_ENGINE_SCHEMA_MAP = new Map(
    WORKFLOW_ENGINE_SCHEMAS.map((schema) => [schema.contractId, schema]),
);
for (const schema of WORKFLOW_ENGINE_SCHEMAS) {
    validateMaterializedPackageSchema(schema, WORKFLOW_ENGINE_SCHEMA_MAP);
}

/**
 * Every engine-owned contract, keyed by id. Package-authored JSON Schema — a
 * contract file or an inline schema in a workflow — may `$ref` any of these, so
 * every layer that resolves a `$ref` closure has to see them: the package schema
 * validator, the catalog type environment and the run's contract closure.
 */
export const WORKFLOW_ENGINE_CONTRACT_SCHEMAS:
    ReadonlyMap<string, MaterializedPackageSchema> = WORKFLOW_ENGINE_SCHEMA_MAP;

export const WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS = Object.freeze(
    [...WORKFLOW_ENGINE_SCHEMA_MAP.keys()].sort(),
);

export function workflowEngineContractArtifact(
    contractId: string,
): WorkflowEngineContractArtifact | null {
    const schema = WORKFLOW_ENGINE_SCHEMA_MAP.get(contractId);
    if (schema === undefined) return null;
    return WorkflowEngineContractArtifactSchema.parse({
        contractId: schema.contractId,
        schemaDigest: schema.schemaDigest,
        effectiveSchemaId: schema.effectiveSchemaId,
        jsonSchema: schema.jsonSchema,
    });
}

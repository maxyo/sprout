import {z} from 'zod';
import {isRecord, stableSha256} from './common';
import {CompiledWorkflowGraphSchema} from './compiler';
import {WorkflowDslSourceSchema} from './dsl';
import {WorkflowLlmSelectionSchema} from './llm-selection';
import {
    createWorkflowResultEnvelopeSchema,
    WorkflowResultEnvelopeSchema,
} from './result-envelope';
import {WorkflowRuntimePolicySchema} from './runtime-policy';

export {JSON_SCHEMA_DRAFT_2020_12} from './json-schema-validation';

export const WORKFLOW_ENGINE_CONTRACT_IDS = Object.freeze({
    resultEnvelope: 'sprout://contracts/workflow-result-envelope',
    runtimePolicy: 'sprout://contracts/workflow-runtime-policy',
    llmSelection: 'sprout://contracts/workflow-llm-selection',
    workflowDsl: 'sprout://contracts/workflow-dsl',
    compiledGraph: 'sprout://contracts/compiled-workflow-graph',
});

export interface WorkflowEngineJsonSchema {
    readonly contractId: string;
    readonly schemaDigest: string;
    readonly effectiveSchemaId: string;
    readonly jsonSchema: Readonly<Record<string, unknown>>;
}

export function generateWorkflowEngineJsonSchema(
    schema: z.ZodType,
    contractId: string,
): WorkflowEngineJsonSchema {
    assertUnversionedContractId(contractId);
    const generated: unknown = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        io: 'input',
        cycles: 'ref',
        reused: 'inline',
    });
    if (!isRecord(generated)) throw new TypeError('Zod did not produce a JSON Schema object.');
    const jsonSchema = cloneJsonObject(generated);
    delete jsonSchema.$schema;
    jsonSchema.$id = contractId;
    const schemaDigest = stableSha256(jsonSchema);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        jsonSchema,
    };
}

export function generateWorkflowResultEnvelopeJsonSchema(
    outputSchema: z.ZodType,
): WorkflowEngineJsonSchema {
    return generateWorkflowEngineJsonSchema(
        createWorkflowResultEnvelopeSchema(outputSchema),
        WORKFLOW_ENGINE_CONTRACT_IDS.resultEnvelope,
    );
}

export const WorkflowResultEnvelopeJsonSchema = generateWorkflowEngineJsonSchema(
    WorkflowResultEnvelopeSchema,
    WORKFLOW_ENGINE_CONTRACT_IDS.resultEnvelope,
);
export const WorkflowRuntimePolicyJsonSchema = generateWorkflowEngineJsonSchema(
    WorkflowRuntimePolicySchema,
    WORKFLOW_ENGINE_CONTRACT_IDS.runtimePolicy,
);
export const WorkflowLlmSelectionJsonSchema = generateWorkflowEngineJsonSchema(
    WorkflowLlmSelectionSchema,
    WORKFLOW_ENGINE_CONTRACT_IDS.llmSelection,
);
export const WorkflowDslJsonSchema = generateWorkflowEngineJsonSchema(
    WorkflowDslSourceSchema,
    WORKFLOW_ENGINE_CONTRACT_IDS.workflowDsl,
);
export const CompiledWorkflowGraphJsonSchema = generateWorkflowEngineJsonSchema(
    CompiledWorkflowGraphSchema,
    WORKFLOW_ENGINE_CONTRACT_IDS.compiledGraph,
);

function assertUnversionedContractId(contractId: string): void {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/.test(contractId)) {
        throw new TypeError('contractId must be an absolute identifier.');
    }
    if (/(?:\/v[0-9]+(?:\/|$)|\.v[0-9]+(?:[./]|$))/i.test(contractId)) {
        throw new TypeError('contractId must not contain a contract version.');
    }
}

function cloneJsonObject(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const cloned: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        const normalized = cloneJsonValue(nested);
        if (normalized !== undefined) cloned[key] = normalized;
    }
    return cloned;
}

function cloneJsonValue(value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new TypeError('JSON Schema contains a non-finite number.');
        return value;
    }
    if (Array.isArray(value)) return value.map((item) => cloneJsonValue(item));
    if (isRecord(value)) return cloneJsonObject(value);
    if (value === undefined) return undefined;
    throw new TypeError(`JSON Schema contains a non-JSON value of type ${typeof value}.`);
}

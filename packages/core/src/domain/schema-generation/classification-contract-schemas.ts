import {z} from '@sprout/sdk/package';
import {
    PREPARED_TASK_CONTEXT_CONTRACT_ID,
    TASK_CONTRACT_ID,
} from '../classification-contract-catalog';
import {CORE_PACKAGE_CONTRACT_SCHEMAS} from '../core-package-contracts';
import {
    PreparedTaskContextSchema,
} from '../../contracts/prepared-task-context';
import {TaskSchema} from '../../contracts/task-definition';
import {
    type WorkflowEngineJsonSchema,
} from './package-support';
import {stableSha256} from '../hashing/stable-json';
import {isRecord} from '../json-values';
import {
    applyClassificationSchemaDescriptionOverlay,
    classificationOverlayContractIds,
} from './schema-description-overlays';

export function generateClassificationContractJsonSchemas():
readonly WorkflowEngineJsonSchema[] {
    return classificationOverlayContractIds()
        .flatMap((contractId) => {
            const schema = CORE_PACKAGE_CONTRACT_SCHEMAS[contractId];
            return schema === undefined
                ? []
                : [generateClassificationContractJsonSchema(schema, contractId)];
        })
        .sort((left, right) => left.contractId < right.contractId ? -1 : 1);
}

export const TaskJsonSchemaIdentity = generateClassificationContractJsonSchema(
    TaskSchema,
    TASK_CONTRACT_ID,
);

export const PreparedTaskContextJsonSchemaIdentity =
    generateClassificationContractJsonSchema(
        PreparedTaskContextSchema,
        PREPARED_TASK_CONTEXT_CONTRACT_ID,
    );

export function generateClassificationContractJsonSchema(
    schema: z.ZodType,
    contractId: string,
): WorkflowEngineJsonSchema {
    const generatedSchema: unknown = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        io: 'input',
        cycles: 'ref',
        reused: 'inline',
    });
    if (!isRecord(generatedSchema)) {
        throw new TypeError('Zod did not produce a JSON Schema object.');
    }
    const generated = {...generatedSchema};
    delete generated.$schema;
    generated.$id = contractId;
    const jsonSchema = applyClassificationSchemaDescriptionOverlay(
        generated,
        contractId,
    );
    const schemaDigest = stableSha256(jsonSchema);
    return {
        contractId,
        schemaDigest,
        effectiveSchemaId:
            `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        jsonSchema,
    };
}

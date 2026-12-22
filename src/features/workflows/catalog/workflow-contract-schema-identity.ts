import {z} from 'zod';
import {
    ContractIdSchema,
    Sha256DigestSchema,
} from '../engine/common';

const EFFECTIVE_SCHEMA_ID_SEPARATOR = '#sha256=';
const MAX_EFFECTIVE_SCHEMA_ID_LENGTH = 512
    + EFFECTIVE_SCHEMA_ID_SEPARATOR.length
    + 64;

export const EffectiveSchemaIdSchema = z
    .string()
    .min(1)
    .max(MAX_EFFECTIVE_SCHEMA_ID_LENGTH)
    .superRefine((value, context) => {
        const separatorIndex = value.lastIndexOf(EFFECTIVE_SCHEMA_ID_SEPARATOR);
        if (separatorIndex <= 0) {
            context.addIssue({
                code: 'custom',
                message: 'must contain a contract identifier and canonical sha256 digest',
            });
            return;
        }
        const contractId = value.slice(0, separatorIndex);
        const digestHex = value.slice(separatorIndex + EFFECTIVE_SCHEMA_ID_SEPARATOR.length);
        const parsedContractId = ContractIdSchema.safeParse(contractId);
        if (!parsedContractId.success || parsedContractId.data !== contractId) {
            context.addIssue({
                code: 'custom',
                message: 'must contain a valid canonical contract identifier',
            });
        }
        if (!Sha256DigestSchema.safeParse(`sha256:${digestHex}`).success) {
            context.addIssue({
                code: 'custom',
                message: 'must contain a lowercase sha256 digest',
            });
        }
    });

export const WorkflowContractSchemaIdentitySchema = z.object({
    contractId: ContractIdSchema,
    schemaDigest: Sha256DigestSchema,
    effectiveSchemaId: EffectiveSchemaIdSchema,
}).strict().superRefine((identity, context) => {
    const expected = formatEffectiveSchemaId(identity.contractId, identity.schemaDigest);
    if (identity.effectiveSchemaId !== expected) {
        context.addIssue({
            code: 'custom',
            path: ['effectiveSchemaId'],
            message: 'must match contractId and schemaDigest',
        });
    }
});

export type WorkflowContractSchemaIdentity =
    z.infer<typeof WorkflowContractSchemaIdentitySchema>;

export function createWorkflowContractSchemaIdentity(
    contractId: string,
    schemaDigest: string,
): WorkflowContractSchemaIdentity {
    const parsed = z.object({
        contractId: ContractIdSchema,
        schemaDigest: Sha256DigestSchema,
    }).strict().parse({contractId, schemaDigest});
    return WorkflowContractSchemaIdentitySchema.parse({
        ...parsed,
        effectiveSchemaId: formatEffectiveSchemaId(
            parsed.contractId,
            parsed.schemaDigest,
        ),
    });
}

function formatEffectiveSchemaId(contractId: string, schemaDigest: string): string {
    return `${contractId}${EFFECTIVE_SCHEMA_ID_SEPARATOR}${schemaDigest.slice('sha256:'.length)}`;
}

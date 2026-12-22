import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    createMaterializedPackageSchemaValidator,
    type MaterializedPackageSchema,
} from '../../../src/features/workflows/catalog/package-schema-materialization';

function materializedSchema(
    contractId: string,
    schemaDigest: string,
): MaterializedPackageSchema {
    return Object.freeze({
        source: 'contract' as const,
        contractId,
        schemaDigest,
        effectiveSchemaId: `${contractId}#digest=${schemaDigest}`,
        jsonSchema: Object.freeze({
            $id: contractId,
            type: 'object',
            properties: {
                ok: {type: 'boolean'},
            },
            additionalProperties: false,
        }),
    });
}

void test('materialized package schema validator compiles each unique schema digest once', () => {
    const shared = materializedSchema(
        'sprout://contracts/shared',
        'sha256:shared',
    );
    const duplicateDigest = materializedSchema(
        'sprout://contracts/shared-alias',
        'sha256:shared',
    );
    let compilerCallCount = 0;
    const validate = createMaterializedPackageSchemaValidator(
        new Map([[shared.contractId, shared]]),
        (schema) => {
            compilerCallCount += 1;
            assert.equal(typeof schema, 'object');
            return schema;
        },
    );

    validate(shared);
    validate(shared);
    validate(duplicateDigest);

    assert.equal(compilerCallCount, 1);
});

void test('materialized package schema validator compiles synthetic schemas against shared contracts', () => {
    const shared = materializedSchema(
        'sprout://contracts/shared',
        'sha256:shared',
    );
    const synthetic: MaterializedPackageSchema = Object.freeze({
        source: 'zod',
        contractId: 'sprout://contracts/synthetic',
        schemaDigest: 'sha256:synthetic',
        effectiveSchemaId: 'sprout://contracts/synthetic#digest=sha256:synthetic',
        jsonSchema: Object.freeze({
            $id: 'sprout://contracts/synthetic',
            type: 'object',
            properties: {
                nested: {
                    $ref: shared.contractId,
                },
            },
            required: ['nested'],
            additionalProperties: false,
        }),
    });
    const validate = createMaterializedPackageSchemaValidator(
        new Map([[shared.contractId, shared]]),
    );

    assert.doesNotThrow(() => validate(synthetic));
    assert.doesNotThrow(() => validate(synthetic));
});

void test('materialized package schema validator rejects a candidate with a stale registered digest', () => {
    const shared = materializedSchema(
        'sprout://contracts/shared',
        'sha256:current',
    );
    const stale = materializedSchema(
        shared.contractId,
        'sha256:stale',
    );
    const validate = createMaterializedPackageSchemaValidator(
        new Map([[shared.contractId, shared]]),
    );

    assert.throws(
        () => validate(stale),
        /does not match its registered contract digest/u,
    );
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    type WorkflowCompilationOptions,
    type WorkflowExpressionProgramEnvironmentRequest,
} from '../../../src/features/workflows/engine/compiler';
import {validateWorkflowData} from '../../../src/features/workflows/engine/data-transfer';
import {
    validateWorkflowCatalogContractCompatibility,
    WorkflowContractSchemaError,
} from '../../../src/features/workflows/engine/contract-compatibility';
import {
    MAX_WORKFLOW_JSON_SCHEMA_ISSUES,
    MAX_WORKFLOW_JSON_SCHEMA_MESSAGE_LENGTH,
    MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH,
    bundleWorkflowContractSchema,
    compileWorkflowJsonSchema,
    createWorkflowContractSchemaCompilationRegistry,
    formatWorkflowJsonSchemaValidationError,
    WorkflowJsonSchemaCompilationError,
} from '../../../src/features/workflows/engine/json-schema-validation';
import {
    WorkflowJsonSchemaSchema,
} from '../../../src/features/workflows/schemas/workflow-json-schema';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';
import {stableSha256} from '../../../src/features/workflows/engine/common';

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

function testScriptEnvironment(_request: WorkflowExpressionProgramEnvironmentRequest) {
    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [],
        variables: [
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: '{mode: string; items: {id: string}[]}'},
            {name: 'item', type: '{id: string}'},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: '{produce: {output: unknown}; done: {output: unknown}}'},
        ],
    });
}

function readToolDescriptor(inputContractId: string, outputContractId: string) {
    const contract = (contractId: string) => {
        const schemaDigest = stableSha256({contractId});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId: `${contractId}#sha256=${schemaDigest.slice(7)}`,
        };
    };
    return {
        effect: 'read' as const,
        idempotent: true,
        surfaces: ['workflow'] as const,
        descriptorDigest: stableSha256({inputContractId, outputContractId}),
        requiredApproval: null,
        packageRuntimeBinding: null,
        input: contract(inputContractId),
        inspection: null,
        output: contract(outputContractId),
    };
}

function compileSchemaTestWorkflow(
    workflow: unknown,
    options: WorkflowCompilationOptions = {},
) {
    return compileWorkflowDsl(workflow, {
        ...options,
        resolveZodEnvironment: testScriptEnvironment,
    });
}

void test('shared workflow validator enforces Draft 2020-12 conditionals and unevaluated keywords', () => {
    const schema = WorkflowJsonSchemaSchema.parse({
        $schema: DRAFT_2020_12,
        type: 'object',
        properties: {
            mode: {enum: ['strict', 'relaxed']},
            token: {type: 'string', minLength: 1},
            account: {type: 'string'},
            confirmation: {type: 'string'},
            score: {type: 'number'},
            tags: {
                type: 'array',
                uniqueItems: true,
                contains: {type: 'string', pattern: '^required'},
                minContains: 2,
            },
        },
        required: ['mode', 'tags'],
        dependentRequired: {
            account: ['confirmation'],
        },
        if: {
            properties: {mode: {const: 'strict'}},
            required: ['mode'],
        },
        then: {
            required: ['token'],
        },
        else: {
            properties: {score: {maximum: 5}},
        },
        unevaluatedProperties: false,
    });
    const validator = compileWorkflowJsonSchema(schema);

    assert.equal(validator.safeParse({
        mode: 'strict',
        token: 'present',
        account: 'A-1',
        confirmation: 'confirmed',
        tags: ['required-a', 'required-b'],
    }).success, true);
    assert.equal(validator.safeParse({
        mode: 'strict',
        tags: ['required-a', 'required-b'],
    }).success, false);
    assert.equal(validator.safeParse({
        mode: 'relaxed',
        account: 'A-1',
        tags: ['required', 'other'],
    }).success, false);
    assert.equal(validator.safeParse({
        mode: 'relaxed',
        tags: ['required-a', 'required-b'],
        uncontracted: true,
    }).success, false);
    assert.equal(validator.safeParse({
        mode: 'relaxed',
        score: 6,
        tags: ['required-a', 'required-b'],
    }).success, false);
    assert.equal(validator.safeParse({
        mode: 'relaxed',
        tags: ['required', 'required'],
    }).success, false);
});

void test('shared workflow validator rejects unknown schema keywords', () => {
    assert.throws(
        () => compileWorkflowJsonSchema({type: 'string', regex: '^ok$'}),
        WorkflowJsonSchemaCompilationError,
    );
});

void test('catalog contract admission uses the shared Draft 2020-12 compiler', () => {
    const contractId = 'sprout://contracts/draft-conditional';
    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map([[contractId, {
            $schema: DRAFT_2020_12,
            $id: contractId,
            type: 'object',
            properties: {
                mode: {type: 'string'},
                token: {type: 'string'},
            },
            if: {
                properties: {mode: {const: 'strict'}},
                required: ['mode'],
            },
            then: {required: ['token']},
            unevaluatedProperties: false,
        }]]),
        workflows: [],
    }));

    assert.throws(
        () => validateWorkflowCatalogContractCompatibility({
            contracts: new Map([[contractId, {
                $schema: DRAFT_2020_12,
                $id: contractId,
                type: 'string',
                regex: '^unsupported$',
            }]]),
            workflows: [],
        }),
        WorkflowContractSchemaError,
    );

    assert.throws(
        () => validateWorkflowCatalogContractCompatibility({
            contracts: new Map([[contractId, {
                $schema: DRAFT_2020_12,
                $id: contractId,
                type: 'string',
                format: 'unsupported-format',
            }]]),
            workflows: [],
        }),
        WorkflowContractSchemaError,
    );
});

void test('catalog compatibility accepts an exact contract handoff containing oneOf', () => {
    const contractId = 'sprout://contracts/exact-one-of-handoff';
    const graph = compileSchemaTestWorkflow({
        dslVersion: 3,
        name: 'exact-one-of-handoff',
        inputSchema: contractId,
        outputSchema: contractId,
        steps: {
            produce: {
            tool: 'test_produce',
            with: '${inputs}',
            },
        },
        returns: '${steps.produce.output}',
    }, {
        resolveToolDescriptor: () => readToolDescriptor(contractId, contractId),
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map([[contractId, {
            $schema: DRAFT_2020_12,
            $id: contractId,
            oneOf: [
                {
                    type: 'object',
                    properties: {kind: {const: 'first'}},
                    required: ['kind'],
                    additionalProperties: false,
                },
                {
                    type: 'object',
                    properties: {kind: {const: 'second'}},
                    required: ['kind'],
                    additionalProperties: false,
                },
            ],
        }]]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('catalog compatibility reuses equivalent inline contract types across exact sites', () => {
    const producerContractId = `sprout://inline-contracts/${'a'.repeat(64)}`;
    const consumerContractId = `sprout://inline-contracts/${'b'.repeat(64)}`;
    const toolInputContractId = 'sprout://contracts/equivalent-inline-tool-input';
    const schemaBody = {
        oneOf: [
            {
                type: 'object',
                properties: {
                    status: {const: 'ready'},
                    payload: {
                        type: 'object',
                        properties: {
                            value: {type: 'string', minLength: 1},
                        },
                        required: ['value'],
                        additionalProperties: false,
                    },
                },
                required: ['status', 'payload'],
                additionalProperties: false,
            },
            {
                type: 'object',
                properties: {
                    status: {const: 'ready'},
                    payload: {
                        type: 'object',
                        properties: {
                            value: {type: 'string', minLength: 1},
                        },
                        required: ['value'],
                        additionalProperties: false,
                    },
                    diagnostics: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                code: {type: 'string', pattern: '^[A-Z_]+$'},
                                retryable: {type: 'boolean'},
                            },
                            required: ['code', 'retryable'],
                            additionalProperties: false,
                        },
                        minItems: 1,
                    },
                },
                required: ['status', 'payload', 'diagnostics'],
                additionalProperties: false,
            },
        ],
    } as const;
    const graph = compileSchemaTestWorkflow({
        dslVersion: 3,
        name: 'equivalent-inline-one-of-handoff',
        inputSchema: consumerContractId,
        outputSchema: consumerContractId,
        steps: {
            produce: {
            tool: 'test_produce',
            with: {},
            },
        },
        returns: '${steps.produce.output}',
    }, {
        resolveToolDescriptor: () =>
            readToolDescriptor(toolInputContractId, producerContractId),
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts: new Map([
            [toolInputContractId, {
                $schema: DRAFT_2020_12,
                $id: toolInputContractId,
                type: 'object',
                additionalProperties: false,
            }],
            [producerContractId, {
                $schema: DRAFT_2020_12,
                $id: producerContractId,
                ...schemaBody,
            }],
            [consumerContractId, {
                $schema: DRAFT_2020_12,
                $id: consumerContractId,
                ...schemaBody,
            }],
        ]),
        workflows: [{name: graph.name, graph}],
    }));
});

void test('bundled cross-contract refs preserve strict validation, projection, and defaults', () => {
    const rootId = 'sprout://contracts/bundled-root';
    const payloadId = 'sprout://contracts/bundled-payload';
    const contracts = {
        [rootId]: {
            $schema: DRAFT_2020_12,
            $id: rootId,
            type: 'object',
            properties: {
                payload: {$ref: `${payloadId}#/$defs/payload`},
            },
            required: ['payload'],
            additionalProperties: false,
        },
        [payloadId]: {
            $schema: DRAFT_2020_12,
            $id: payloadId,
            $defs: {
                payload: {
                    type: 'object',
                    properties: {
                        id: {type: 'string', pattern: '^P-[0-9]+$'},
                        mode: {type: 'string', default: 'safe'},
                    },
                    required: ['id'],
                    additionalProperties: false,
                },
            },
        },
    } as const;
    const bundled = bundleWorkflowContractSchema(rootId, contracts);
    const strict = compileWorkflowJsonSchema(bundled);

    assert.equal(strict.safeParse({payload: {id: 'P-1'}}).success, true);
    assert.equal(strict.safeParse({payload: {id: 'invalid'}}).success, false);
    assert.equal(strict.safeParse({
        payload: {id: 'P-1', extra: true},
        rootExtra: true,
    }).success, false);

    const projected = compileWorkflowJsonSchema(bundled, {
        projectAdditionalProperties: true,
    }).safeParse({
        payload: {id: 'P-1', extra: true},
        rootExtra: true,
    });
    assert.equal(projected.success, true);
    if (projected.success) {
        assert.deepEqual(projected.data, {
            payload: {id: 'P-1', mode: 'safe'},
        });
    }
    const normalized = validateWorkflowData({
        payload: {id: 'P-2', extra: true},
        rootExtra: true,
    }, bundled, 'bundled projection');
    assert.equal(Object.getPrototypeOf(normalized), null);
    assert.equal(Object.getPrototypeOf(normalized.payload), null);
    assert.deepEqual(JSON.parse(JSON.stringify(normalized)), {
        payload: {id: 'P-2', mode: 'safe'},
    });
});

void test('projection removes properties rejected by unevaluatedProperties before strict validation', () => {
    const schema = {
        $schema: DRAFT_2020_12,
        type: 'object',
        properties: {
            known: {type: 'string'},
            nested: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {value: {type: 'number'}},
                    unevaluatedProperties: false,
                },
            },
        },
        required: ['known', 'nested'],
        unevaluatedProperties: false,
    } as const;
    const input = {
        known: 'value',
        nested: [{value: 1, nestedExtra: true}],
        rootExtra: true,
    };
    const parsed = compileWorkflowJsonSchema(schema, {
        applyDefaults: false,
        projectAdditionalProperties: true,
    }).safeParse(input);

    assert.equal(parsed.success, true);
    if (parsed.success) {
        assert.deepEqual(parsed.data, {
            known: 'value',
            nested: [{value: 1}],
        });
    }
    assert.deepEqual(input, {
        known: 'value',
        nested: [{value: 1, nestedExtra: true}],
        rootExtra: true,
    });
});

void test('union projection selects a branch on a clone before applying defaults and dropping extras', () => {
    const schema = {
        $schema: DRAFT_2020_12,
        oneOf: [
            {
                type: 'object',
                properties: {
                    kind: {const: 'alpha'},
                    alpha: {type: 'string', default: 'default-alpha'},
                },
                required: ['kind', 'alpha'],
                additionalProperties: false,
            },
            {
                type: 'object',
                properties: {
                    kind: {const: 'beta'},
                    beta: {type: 'integer', default: 7},
                },
                required: ['kind', 'beta'],
                additionalProperties: false,
            },
        ],
        unevaluatedProperties: false,
    } as const;
    const input = {kind: 'alpha', ignored: true};
    const parsed = compileWorkflowJsonSchema(schema, {
        projectAdditionalProperties: true,
    }).safeParse(input);

    assert.equal(parsed.success, true);
    if (parsed.success) {
        assert.deepEqual(parsed.data, {
            kind: 'alpha',
            alpha: 'default-alpha',
        });
    }
    assert.deepEqual(input, {kind: 'alpha', ignored: true});
});

void test('anyOf projection selects the viable branch that preserves the most input data', () => {
    const schema = {
        $schema: DRAFT_2020_12,
        anyOf: [
            {
                type: 'object',
                properties: {kind: {type: 'string'}},
                required: ['kind'],
                additionalProperties: false,
            },
            {
                type: 'object',
                properties: {
                    kind: {type: 'string'},
                    payload: {
                        type: 'object',
                        properties: {value: {type: 'string'}},
                        required: ['value'],
                        additionalProperties: false,
                    },
                },
                required: ['kind', 'payload'],
                additionalProperties: false,
            },
        ],
        unevaluatedProperties: false,
    } as const;
    const parsed = compileWorkflowJsonSchema(schema, {
        projectAdditionalProperties: true,
    }).safeParse({
        kind: 'detailed',
        payload: {value: 'preserved'},
        ignored: true,
    });

    assert.equal(parsed.success, true);
    if (parsed.success) {
        assert.deepEqual(parsed.data, {
            kind: 'detailed',
            payload: {value: 'preserved'},
        });
    }
});

void test('anyOf projection charges recursively for deleting a whole subtree', () => {
    const schema = {
        $schema: DRAFT_2020_12,
        anyOf: [
            {
                type: 'object',
                properties: {kind: {type: 'string'}},
                required: ['kind'],
                additionalProperties: false,
            },
            {
                type: 'object',
                properties: {
                    kind: {type: 'string'},
                    payload: {
                        type: 'object',
                        properties: {value: {type: 'string'}},
                        required: ['value'],
                        additionalProperties: false,
                    },
                },
                required: ['kind', 'payload'],
                additionalProperties: false,
            },
        ],
        unevaluatedProperties: false,
    } as const;
    const parsed = compileWorkflowJsonSchema(schema, {
        projectAdditionalProperties: true,
    }).safeParse({
        kind: 'detailed',
        payload: {
            value: 'preserved',
            firstExtra: true,
            secondExtra: true,
        },
    });

    assert.equal(parsed.success, true);
    if (parsed.success) {
        assert.deepEqual(parsed.data, {
            kind: 'detailed',
            payload: {value: 'preserved'},
        });
    }
});

void test('nested union normalization preserves oneOf exclusivity and applies the selected defaults', () => {
    const exclusivePayload = {
        oneOf: [
            {
                type: 'object',
                properties: {
                    kind: {const: 'left'},
                    value: {type: 'string', default: 'left-default'},
                },
                required: ['kind', 'value'],
                additionalProperties: false,
            },
            {
                type: 'object',
                properties: {
                    kind: {const: 'right'},
                    value: {type: 'number', default: 3},
                },
                required: ['kind', 'value'],
                additionalProperties: false,
            },
        ],
    } as const;
    const schema = {
        $schema: DRAFT_2020_12,
        type: 'object',
        properties: {payload: exclusivePayload},
        required: ['payload'],
        additionalProperties: false,
    } as const;
    const parsed = compileWorkflowJsonSchema(schema, {
        projectAdditionalProperties: true,
    }).safeParse({payload: {kind: 'right', ignored: true}});

    assert.equal(parsed.success, true);
    if (parsed.success) {
        assert.deepEqual(parsed.data, {
            payload: {kind: 'right', value: 3},
        });
    }

    const ambiguous = compileWorkflowJsonSchema({
        oneOf: [
            {type: 'object', properties: {value: {type: 'string'}}},
            {type: 'object', properties: {value: {type: 'string'}}},
        ],
    }).safeParse({value: 'matches-both'});
    assert.equal(ambiguous.success, false);
});

void test('bundled external refs retain standard formats', () => {
    const rootId = 'sprout://contracts/formatted-root';
    const identityId = 'sprout://contracts/formatted-identity';
    const bundled = bundleWorkflowContractSchema(rootId, {
        [rootId]: {
            $schema: DRAFT_2020_12,
            $id: rootId,
            type: 'object',
            properties: {
                identity: {$ref: `${identityId}#/$defs/identity`},
            },
            required: ['identity'],
            additionalProperties: false,
        },
        [identityId]: {
            $schema: DRAFT_2020_12,
            $id: identityId,
            $defs: {
                identity: {
                    type: 'object',
                    properties: {
                        id: {type: 'string', format: 'uuid'},
                        email: {type: 'string', format: 'email'},
                    },
                    required: ['id', 'email'],
                    additionalProperties: false,
                },
            },
        },
    });
    const validator = compileWorkflowJsonSchema(bundled);

    assert.equal(validator.safeParse({
        identity: {
            id: '7da60de2-b780-4a46-8fcb-16b70d850d4f',
            email: 'owner@example.test',
        },
    }).success, true);
    assert.equal(validator.safeParse({
        identity: {
            id: 'not-a-uuid',
            email: 'not-an-email',
        },
    }).success, false);
});

void test('shared contract compilation registry compiles repeated cross-contract roots without rebundling', () => {
    const sharedId = 'sprout://contracts/shared';
    const rootId = 'sprout://contracts/root';
    const registry = createWorkflowContractSchemaCompilationRegistry({
        [sharedId]: {
            $id: sharedId,
            type: 'object',
            properties: {
                ok: {type: 'boolean'},
            },
            required: ['ok'],
            additionalProperties: false,
        },
        [rootId]: {
            $id: rootId,
            type: 'object',
            properties: {
                nested: {$ref: sharedId},
            },
            required: ['nested'],
            additionalProperties: false,
        },
    });

    assert.doesNotThrow(() => registry.assertCompiles(rootId));
    assert.doesNotThrow(() => registry.assertCompiles(rootId));
    assert.doesNotThrow(() => registry.assertCompiles(sharedId));
});

void test('shared contract compilation registry rejects invalid contract schemas and unresolved synthetic refs', () => {
    const validId = 'sprout://contracts/valid';
    const registry = createWorkflowContractSchemaCompilationRegistry({
        [validId]: {
            $id: validId,
            type: 'object',
            properties: {
                ok: {type: 'boolean'},
            },
            additionalProperties: false,
        },
        'sprout://contracts/invalid': {
            $id: 'sprout://contracts/invalid',
            type: 42,
        } as unknown as Record<string, unknown>,
        'sprout://contracts/dangling': {
            $id: 'sprout://contracts/dangling',
            type: 'object',
            properties: {
                missing: {$ref: 'sprout://contracts/missing'},
            },
            additionalProperties: false,
        },
    });

    assert.throws(
        () => registry.assertContractValid('sprout://contracts/invalid'),
        WorkflowJsonSchemaCompilationError,
    );
    assert.throws(
        () => registry.assertCompiles('sprout://contracts/synthetic', {
            $id: 'sprout://contracts/synthetic',
            type: 'object',
            properties: {
                missing: {$ref: 'sprout://contracts/missing'},
            },
            additionalProperties: false,
        }),
        /unavailable for validation/u,
    );
    assert.throws(
        () => registry.assertContractValid('sprout://contracts/dangling'),
        /unavailable for validation/u,
    );
    assert.doesNotThrow(() => registry.assertContractValid(validId));
});

void test('defaults can be disabled explicitly and validation never mutates caller data', () => {
    const schema = {
        $schema: DRAFT_2020_12,
        type: 'object',
        properties: {
            mode: {type: 'string', default: 'safe'},
        },
        required: ['mode'],
        additionalProperties: false,
    } as const;
    const input: Record<string, unknown> = {};

    const withoutDefaults = compileWorkflowJsonSchema(schema, {
        applyDefaults: false,
    }).safeParse(input);
    assert.equal(withoutDefaults.success, false);
    assert.deepEqual(input, {});

    const withDefaults = compileWorkflowJsonSchema(schema, {
        applyDefaults: true,
    }).safeParse(input);
    assert.equal(withDefaults.success, true);
    if (withDefaults.success) assert.deepEqual(withDefaults.data, {mode: 'safe'});
    assert.deepEqual(input, {});
});

void test('validation diagnostics have exact property paths and hard output bounds', () => {
    const longProperty = `missing-${'x'.repeat(MAX_WORKFLOW_JSON_SCHEMA_MESSAGE_LENGTH * 2)}`;
    const properties = Object.fromEntries([
        [longProperty, {type: 'string'}],
        ...Array.from({length: MAX_WORKFLOW_JSON_SCHEMA_ISSUES * 2}, (_, index) => [
            `field-${index}`,
            {type: 'string'},
        ]),
    ]);
    const validator = compileWorkflowJsonSchema({
        $schema: DRAFT_2020_12,
        type: 'object',
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
    }, {
        applyDefaults: false,
    });
    const parsed = validator.safeParse({});

    assert.equal(parsed.success, false);
    if (parsed.success) return;
    assert.equal(parsed.error.issues.length, MAX_WORKFLOW_JSON_SCHEMA_ISSUES);
    assert.equal(parsed.error.issuesTruncated, true);
    assert.equal(parsed.error.issues[0]?.instancePath.startsWith('/missing-'), true);
    for (const issue of parsed.error.issues) {
        assert.ok(issue.instancePath.length <= MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH);
        assert.ok(issue.schemaPath.length <= MAX_WORKFLOW_JSON_SCHEMA_PATH_LENGTH);
        assert.ok(issue.message.length <= MAX_WORKFLOW_JSON_SCHEMA_MESSAGE_LENGTH);
    }
    assert.match(formatWorkflowJsonSchemaValidationError(parsed.error), /additional validation issues omitted/u);
});

void test('catalog branch and forEach typing resolve the same cross-contract Draft schemas', () => {
    const parentInputId = 'sprout://contracts/typed-parent-input';
    const sharedId = 'sprout://contracts/typed-shared';
    const childInputId = 'sprout://contracts/typed-child-input';
    const emptyOutputId = 'sprout://contracts/typed-empty-output';
    const contracts = new Map<string, Readonly<Record<string, unknown>>>([
        [parentInputId, {
            $schema: DRAFT_2020_12,
            $id: parentInputId,
            type: 'object',
            properties: {
                mode: {$ref: `${sharedId}#/$defs/mode`},
                items: {$ref: `${sharedId}#/$defs/items`},
            },
            required: ['mode', 'items'],
            additionalProperties: false,
        }],
        [sharedId, {
            $schema: DRAFT_2020_12,
            $id: sharedId,
            $defs: {
                mode: {
                    type: 'string',
                    enum: ['first', 'second'],
                },
                item: {
                    type: 'object',
                    properties: {id: {type: 'string'}},
                    required: ['id'],
                    additionalProperties: false,
                },
                items: {
                    type: 'array',
                    items: {$ref: '#/$defs/item'},
                },
            },
        }],
        [childInputId, {
            $schema: DRAFT_2020_12,
            $id: childInputId,
            type: 'object',
            properties: {
                item: {$ref: `${sharedId}#/$defs/item`},
            },
            required: ['item'],
            additionalProperties: false,
        }],
        [emptyOutputId, {
            $schema: DRAFT_2020_12,
            $id: emptyOutputId,
            type: 'object',
            additionalProperties: false,
        }],
    ]);
    const child = compileSchemaTestWorkflow({
        dslVersion: 3,
        name: 'typed-child',
        inputSchema: childInputId,
        outputSchema: emptyOutputId,
        steps: {done: {value: {}}},
        returns: '${steps.done.output}',
    });
    const parent = compileSchemaTestWorkflow({
        dslVersion: 3,
        name: 'typed-parent',
        inputSchema: parentInputId,
        outputSchema: emptyOutputId,
        steps: {
            choose: {
                branch: {
                    value: '${inputs.mode}',
                    allowedValues: ['first', 'second'],
                    cases: [
                        {value: 'first', target: {step: 'iterate'}},
                        {value: 'second', target: {step: 'iterate'}},
                    ],
                },
            },
            iterate: {
                forEach: {
                    items: '${inputs.items}',
                    key: '${item.id}',
                    maxItems: 2,
                    maxConcurrency: 1,
                    execution: 'nested',
                    workflow: 'typed-child',
                    with: {item: '${item}'},
                },
            },
        },
        returns: {},
    });

    assert.doesNotThrow(() => validateWorkflowCatalogContractCompatibility({
        contracts,
        workflows: [
            {name: 'typed-child', graph: child},
            {name: 'typed-parent', graph: parent},
        ],
    }));
});

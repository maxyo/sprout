import assert from 'node:assert/strict';
import test from 'node:test';
import {z} from 'zod';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    type JsonSchemaZodSynthesisError,
    synthesizeZodFromJsonSchema,
    trySynthesizeZodFromJsonSchema,
} from '../../../src/features/workflows/engine/json-schema-zod-synthesis';
import {compileZodScriptType} from '../../../src/features/workflows/engine/zod-script-bridge';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';

const CONTRACT_ID = 'sprout://inline-contracts/test';

type JsonSchema = Readonly<Record<string, unknown>>;

/**
 * Asserts on the JavaScript type the synthesised schema produces rather than on its
 * Zod internals: the JavaScript type is the whole point of the synthesis, and `_zod`
 * shape is an implementation detail that changes between Zod releases.
 */
function scriptTypeOf(schema: JsonSchema): string {
    return compilationOf(schema).scriptType;
}

/**
 * Compiles under a caller-chosen digest. Object type names hash the schema
 * digest, so two schemas can only be compared structurally when they are
 * compiled under the same identity.
 */
function compilationOf(
    schema: JsonSchema,
    digestSource: JsonSchema = schema,
): ReturnType<typeof compileZodScriptType> {
    const withId = {$id: CONTRACT_ID, ...schema};
    return compileZodScriptType(synthesizeZodFromJsonSchema(CONTRACT_ID, withId), {
        registry: new ZodContractRegistry(),
        contractId: CONTRACT_ID,
        schemaDigest: stableSha256({$id: CONTRACT_ID, ...digestSource}),
    });
}

const FIXED_IDENTITY: JsonSchema = {marker: 'fixed'};

function object(properties: JsonSchema, required: readonly string[] = []): JsonSchema {
    return {
        type: 'object',
        properties,
        required: [...required],
        additionalProperties: false,
    };
}

function rejection(schema: JsonSchema): JsonSchemaZodSynthesisError {
    const outcome = trySynthesizeZodFromJsonSchema(CONTRACT_ID, {$id: CONTRACT_ID, ...schema});
    assert.equal(outcome.ok, false, 'expected the schema to be rejected');
    assert.ok(!outcome.ok);
    return outcome.error;
}

void test('scalars map onto their JavaScript counterparts', () => {
    assert.equal(scriptTypeOf({type: 'string'}), 'string');
    assert.equal(scriptTypeOf({type: 'boolean'}), 'boolean');
    assert.equal(scriptTypeOf({type: 'number'}), 'number');
    assert.equal(scriptTypeOf({type: 'integer'}), 'number', 'JavaScript uses number for integers');
    assert.equal(scriptTypeOf({type: 'null'}), 'null');
});

void test('arrays and records carry their element type', () => {
    assert.equal(scriptTypeOf({type: 'array', items: {type: 'string'}}), 'Array<string>');
    assert.equal(
        scriptTypeOf({type: 'array', items: {type: 'array', items: {type: 'number'}}}),
        'Array<Array<number>>',
    );
    assert.equal(
        scriptTypeOf({type: 'object', additionalProperties: {type: 'string'}}),
        'Record<string, string>',
    );
});

void test('an object becomes a nominal type whose fields carry their own types', () => {
    const compilation = compilationOf(object(
        {name: {type: 'string'}, count: {type: 'integer'}},
        ['name', 'count'],
    ));
    assert.match(compilation.scriptType, /^SproutContract_[0-9a-f]{24}$/u);
    const named = compilation.namedTypes.find((type) => type.name === compilation.scriptType);
    assert.ok(named);
    assert.deepEqual({...named.fields}, {count: 'number', name: 'string'});
});

void test('a property outside required retains its type with undefined', () => {
    const compilation = compilationOf(object({name: {type: 'string'}}, []));
    const named = compilation.namedTypes.find((type) => type.name === compilation.scriptType);
    assert.ok(named);
    assert.equal(named.fields.name, '(string) | undefined');
});

void test('enum and const narrow to their scalar type', () => {
    assert.equal(scriptTypeOf({enum: ['low', 'high']}), '"low" | "high"');
    assert.equal(scriptTypeOf({const: 'exact'}), '"exact"');
    assert.equal(scriptTypeOf({const: 7}), '7');
    assert.equal(scriptTypeOf({const: true}), 'true');
    assert.equal(scriptTypeOf({const: null}), 'null');
    assert.equal(scriptTypeOf({enum: ['a', 1]}), '"a" | 1', 'mixed enums retain each literal');
});

void test('both nullable spellings agree with each other and with Zod', () => {
    const viaTypeArray = compilationOf(
        object({a: {type: ['string', 'null']}}, ['a']),
        FIXED_IDENTITY,
    );
    const viaAnyOf = compilationOf(
        object({a: {anyOf: [{type: 'string'}, {type: 'null'}]}}, ['a']),
        FIXED_IDENTITY,
    );
    assert.equal(viaTypeArray.environmentDigest, viaAnyOf.environmentDigest);

    const fromZod = compileZodScriptType(z.strictObject({a: z.string().nullable()}), {
        registry: new ZodContractRegistry(),
        contractId: CONTRACT_ID,
        schemaDigest: viaTypeArray.schemaDigest,
    });
    assert.equal(
        fromZod.environmentDigest,
        viaTypeArray.environmentDigest,
        'a JSON-Schema-authored contract must type identically to the Zod original',
    );
});

void test('unions retain their precise members', () => {
    assert.equal(scriptTypeOf({anyOf: [{type: 'string'}, {type: 'number'}]}), 'string | number');
    assert.equal(scriptTypeOf({anyOf: [{const: 'a'}, {const: 'b'}]}), '"a" | "b"');
    assert.equal(
        scriptTypeOf({oneOf: [{type: 'string'}, {type: 'number'}]}),
        'string | number',
        'oneOf is projected exactly like anyOf; exclusivity stays with Ajv',
    );
});

void test('a cross-contract $ref resolves through the registry', () => {
    const registry = new ZodContractRegistry();
    const target = 'sprout://contracts/target';
    const targetSchema = z.strictObject({value: z.string()});
    const targetDigest = stableSha256({$id: target});
    registry.register({contractId: target, schemaDigest: targetDigest}, targetSchema);

    const source = {$id: CONTRACT_ID, ...object({ref: {$ref: target}}, ['ref'])};
    const compilation = compileZodScriptType(
        synthesizeZodFromJsonSchema(CONTRACT_ID, source),
        {
            registry,
            contractId: CONTRACT_ID,
            schemaDigest: stableSha256(source),
            contractRefDigests: new Map([[target, targetDigest]]),
        },
    );
    const named = compilation.namedTypes.find((type) => type.name === compilation.scriptType);
    assert.ok(named);
    assert.match(String(named.fields.ref), /^SproutContract_[0-9a-f]{24}$/u);
});

void test('a recursive local $ref terminates and shares one instance per pointer', () => {
    const schema = {
        $defs: {
            node: {
                type: 'object',
                properties: {label: {type: 'string'}, child: {$ref: '#/$defs/node'}},
                required: ['label'],
                additionalProperties: false,
            },
        },
        $ref: '#/$defs/node',
    } as const;
    const compilation = compilationOf(schema);
    assert.ok(compilation.namedTypes.length > 0);

    assert.equal(
        compilationOf(schema, FIXED_IDENTITY).environmentDigest,
        compilationOf(schema, FIXED_IDENTITY).environmentDigest,
        'synthesis is deterministic',
    );
});

void test('a local $ref can traverse array indices in a JSON pointer', () => {
    const schema = synthesizeZodFromJsonSchema(CONTRACT_ID, {
        $id: CONTRACT_ID,
        $defs: {
            choice: {
                anyOf: [
                    {type: 'string'},
                    {type: 'number'},
                ],
            },
        },
        $ref: '#/$defs/choice/anyOf/1',
    });

    assert.equal(schema.parse(7), 7);
    assert.throws(() => schema.parse('wrong-branch'));
});

void test('a local $ref rejects malformed JSON Pointer escape sequences', () => {
    const error = rejection({
        $defs: {
            'bad~2segment': {type: 'string'},
        },
        $ref: '#/$defs/bad~2segment',
    });

    assert.match(error.message, /not a valid JSON pointer/u);
    assert.equal(error.pointer, '/$ref');
});

void test('restriction-only keywords are accepted and left to Ajv', () => {
    const constrained = object({
        text: {type: 'string', minLength: 1, maxLength: 10, pattern: '^a', format: 'email'},
        size: {type: 'integer', minimum: 0, maximum: 5, multipleOf: 1},
        list: {type: 'array', items: {type: 'string'}, minItems: 1, uniqueItems: true},
    }, ['text', 'size', 'list']);
    const plain = object({
        text: {type: 'string'},
        size: {type: 'integer'},
        list: {type: 'array', items: {type: 'string'}},
    }, ['text', 'size', 'list']);
    assert.equal(
        compilationOf(constrained, FIXED_IDENTITY).environmentDigest,
        compilationOf(plain, FIXED_IDENTITY).environmentDigest,
        'constraints must not change the derived type',
    );

    // A value Ajv accepts must survive the synthesised parse untouched: Zod
    // counts UTF-16 units where Ajv counts code points, so translating
    // minLength would reject an emoji-bearing string the contract admits.
    const parsed = synthesizeZodFromJsonSchema(CONTRACT_ID, {
        $id: CONTRACT_ID,
        ...object({text: {type: 'string', minLength: 2, maxLength: 2}}, ['text']),
    }).parse({text: '👍'});
    assert.deepEqual(parsed, {text: '👍'});
});

void test('default is left to Ajv rather than applied a second time', () => {
    const schema = synthesizeZodFromJsonSchema(CONTRACT_ID, {
        $id: CONTRACT_ID,
        ...object({flag: {type: 'boolean', default: true}}, []),
    });
    assert.deepEqual(schema.parse({}), {}, 'Ajv materialises defaults before Zod runs');
});

void test('an object must declare additionalProperties so no accepted field is dropped', () => {
    const error = rejection({type: 'object', properties: {a: {type: 'string'}}});
    assert.match(error.message, /additionalProperties/u);
    assert.equal(error.pointer, '/');

    const closed = synthesizeZodFromJsonSchema(CONTRACT_ID, {
        $id: CONTRACT_ID,
        ...object({a: {type: 'string'}}, ['a']),
    });
    assert.throws(() => closed.parse({a: 'x', extra: 1}));

    const open = synthesizeZodFromJsonSchema(CONTRACT_ID, {
        $id: CONTRACT_ID,
        type: 'object',
        properties: {a: {type: 'string'}},
        required: ['a'],
        additionalProperties: true,
    });
    assert.deepEqual(
        open.parse({a: 'x', extra: 1}),
        {a: 'x', extra: 1},
        'an open object must not silently drop what Ajv accepted',
    );
});

void test('structural keywords outside the subset are rejected with a pointer', () => {
    const cases: ReadonlyArray<readonly [string, JsonSchema, string]> = [
        ['allOf', {allOf: [{type: 'string'}]}, '/allOf'],
        ['not', {not: {type: 'string'}}, '/not'],
        ['if', {if: {type: 'string'}}, '/if'],
        ['patternProperties', {patternProperties: {'^a': {type: 'string'}}}, '/patternProperties'],
        ['unevaluatedProperties', {unevaluatedProperties: false}, '/unevaluatedProperties'],
        ['prefixItems', {type: 'array', prefixItems: [{type: 'string'}]}, '/prefixItems'],
        ['$dynamicRef', {$dynamicRef: '#x'}, '/$dynamicRef'],
    ];
    for (const [label, schema, pointer] of cases) {
        const error = rejection(schema);
        assert.equal(error.pointer, pointer, label);
        assert.equal(error.contractId, CONTRACT_ID, label);
    }
});

void test('rejections point at the offending node, not at the root', () => {
    const error = rejection(object({
        outer: object({inner: {type: 'array', items: {allOf: [{type: 'string'}]}}}, ['inner']),
    }, ['outer']));
    assert.equal(error.pointer, '/properties/outer/properties/inner/items/allOf');
});

void test('shapes with no statically knowable type are rejected', () => {
    assert.match(rejection({}).message, /type, enum, const, anyOf, oneOf or \$ref/u);
    assert.match(rejection({type: 'array'}).message, /must declare items/u);
    assert.match(rejection({type: 'object', additionalProperties: true}).message, /statically known/u);
    assert.match(rejection({type: 'object', additionalProperties: false}).message, /empty object/u);
    assert.match(rejection({type: 'string', unknownKeyword: 1}).message, /unsupported/u);
    assert.match(rejection({type: ['string', 'number']}).message, /\[type, "null"\] pair/u);
    assert.match(rejection({const: {a: 1}}).message, /string, number, boolean or null/u);
});

void test('a $ref must be whole-contract and cannot carry siblings', () => {
    assert.match(
        rejection({$ref: 'sprout://contracts/x#/$defs/y'}).message,
        /cannot carry a fragment/u,
    );
    assert.match(rejection({$ref: 'not-a-contract-id'}).message, /absolute contract id/u);
    assert.match(rejection({$ref: '#/$defs/missing'}).message, /does not resolve/u);
    assert.match(
        rejection({$ref: 'sprout://contracts/x', type: 'string'}).message,
        /cannot be combined with/u,
    );
});

void test('a property name that could reach the prototype chain is rejected', () => {
    // Written through JSON.parse: a `__proto__` key in an object literal sets
    // the prototype instead of creating an own property.
    const error = rejection({
        type: 'object',
        properties: JSON.parse('{"__proto__": {"type": "string"}}') as JsonSchema,
        additionalProperties: false,
    });
    assert.match(error.message, /is not allowed/u);
    assert.equal(error.pointer, '/properties/__proto__');
});

void test('node and depth budgets are enforced', () => {
    const deep = (levels: number): JsonSchema => levels === 0
        ? {type: 'string'}
        : {type: 'array', items: deep(levels - 1)};
    const attempt = (limits: {maxDepth?: number; maxNodes?: number}): string => {
        const outcome = trySynthesizeZodFromJsonSchema(
            CONTRACT_ID,
            {$id: CONTRACT_ID, ...deep(40)},
            limits,
        );
        assert.equal(outcome.ok, false);
        assert.ok(!outcome.ok);
        return outcome.error.message;
    };
    assert.match(attempt({maxDepth: 8}), /nesting exceeds 8 levels/u);
    assert.match(attempt({maxNodes: 5}), /exceeds 5 nodes/u);
});

/**
 * The synthesiser is engine code, not pinned artifact bytes, so a change to it
 * silently changes the Zod behind an already-frozen catalog snapshot. Pinning
 * these digests turns any such change into a loud failure that has to be made
 * deliberately.
 */
void test('golden environment digests pin the synthesiser against accidental drift', () => {
    const corpus: ReadonlyArray<readonly [string, JsonSchema]> = [
        ['string', {type: 'string'}],
        ['integer', {type: 'integer'}],
        ['null', {type: 'null'}],
        ['array-of-string', {type: 'array', items: {type: 'string'}}],
        ['record-of-number', {type: 'object', additionalProperties: {type: 'number'}}],
        ['closed-object', object({a: {type: 'string'}}, ['a'])],
        ['open-object', {
            type: 'object',
            properties: {a: {type: 'string'}},
            required: ['a'],
            additionalProperties: true,
        }],
        ['catchall-object', {
            type: 'object',
            properties: {a: {type: 'string'}},
            required: ['a'],
            additionalProperties: {type: 'number'},
        }],
        ['optional-field', object({a: {type: 'string'}}, [])],
        ['string-enum', {enum: ['low', 'high']}],
        ['literal', {const: 'exact'}],
        ['nullable-type-array', object({a: {type: ['string', 'null']}}, ['a'])],
        ['nullable-any-of', object({a: {anyOf: [{type: 'string'}, {type: 'null'}]}}, ['a'])],
        ['heterogeneous-union', {anyOf: [{type: 'string'}, {type: 'number'}]}],
        ['nested-object', object({
            inner: object({deep: {type: 'array', items: {type: 'boolean'}}}, ['deep']),
        }, ['inner'])],
    ];
    const digests = Object.fromEntries(
        corpus.map(([name, schema]) => [
            name,
            compilationOf(schema, FIXED_IDENTITY).environmentDigest,
        ]),
    );
    assert.deepEqual(digests, GOLDEN_DIGESTS);
});

const GOLDEN_DIGESTS: Readonly<Record<string, string>> = {
    "string": "sha256:37fa7fc18ae400c1fbd2d0675c79d7dff4513d8af3b9287a5faca5bf051c95e6",
    "integer": "sha256:40fc24fb6a70e5d863984120448c697cea01e5af6a680664cdb53525f2cfba2d",
    "null": "sha256:53fab8ea5fe5e2648243f8e054dc578d9fc930c1695d919c968d7b42eb854eb5",
    "array-of-string": "sha256:35ed2d1e5b126bfb43a02fb307a819955de3abee49cf966b10a8d9b9e8a27fcd",
    "record-of-number": "sha256:cc7a9090edc0e4df3c19e422324b2f6a43b8b0a548fb3c51ca3a9751577a1a80",
    "closed-object": "sha256:d7ee218a9933e8d6978b49d9c5b06f82928592f370d70225352caf30c6ef6f08",
    "open-object": "sha256:dd3f7373c3741842fc6fc23529272c4d57983408a5e821d8e860c7ccc350e98f",
    "catchall-object": "sha256:22e51bdf593c497c1d5792c174bbcc92c7e87bf13849dcab7ecb42420a21b4b1",
    "optional-field": "sha256:af63241849174b53bd27520d1000587acb95e9e1f6d0e2ab50a82a3d5925ac98",
    "string-enum": "sha256:ae7f2a435029e13decf9c427eef141d3c627c41e48149ece3c6c97a82aea1e97",
    "literal": "sha256:eb6c5c3f586e5889812d43e4c7a96294ac0fc266784107755b4ed4510a1ae4a4",
    "nullable-type-array": "sha256:d7a28392b5090a5189a33c0b3dbdaec6492bd73e868809c592eef39d7db9f259",
    "nullable-any-of": "sha256:d7a28392b5090a5189a33c0b3dbdaec6492bd73e868809c592eef39d7db9f259",
    "heterogeneous-union": "sha256:230b2c398080d533b629571ed60843352c70e9cc36ce35ef92854ffedca108dc",
    "nested-object": "sha256:4178672be0975eba423e5876e8f835acdb926e2e1003773398f6721214e1b681",
};

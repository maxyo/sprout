import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    contractRef,
    defineContract,
    getContractId,
    getSchemas,
    requireContractId,
} from '@sprout/sdk';
import {z} from 'zod';

void test('defineContract tags the schema it is given without replacing it', () => {
    const schema = z.object({value: z.string()}).strict();
    const declared = defineContract('sprout://contracts/decl-identity', schema);

    // Identity is the contract: a tool binds by passing this exact object, and a
    // dependency's schema is bundled per consumer, so a clone would lose the link.
    assert.equal(declared, schema);
    assert.equal(getContractId(declared), 'sprout://contracts/decl-identity');
    assert.equal(requireContractId(schema), 'sprout://contracts/decl-identity');
});

void test('defineContract leaves the generated JSON Schema untouched', () => {
    const plain = z.object({value: z.string()}).strict();
    const expected = z.toJSONSchema(plain, {target: 'draft-2020-12', io: 'input'});
    const declared = defineContract('sprout://contracts/decl-json', plain);

    assert.deepEqual(
        z.toJSONSchema(declared, {target: 'draft-2020-12', io: 'input'}),
        expected,
    );
});

void test('an undeclared schema has no contract id', () => {
    const schema = z.object({}).strict();

    assert.equal(getContractId(schema), undefined);
    assert.equal(getContractId(undefined), undefined);
    assert.equal(getContractId('sprout://contracts/decl-string'), undefined);
    assert.throws(() => requireContractId(schema), /not declared with defineContract/u);
});

void test('defineContract is idempotent for the same schema and id', () => {
    const schema = z.object({value: z.string()}).strict();
    defineContract('sprout://contracts/decl-repeat', schema);

    assert.equal(
        defineContract('sprout://contracts/decl-repeat', schema),
        schema,
    );
});

void test('one schema cannot be declared as two contracts', () => {
    const schema = z.object({value: z.string()}).strict();
    defineContract('sprout://contracts/decl-first', schema);

    assert.throws(
        () => defineContract('sprout://contracts/decl-second', schema),
        /already declared as contract "sprout:\/\/contracts\/decl-first"/u,
    );
    assert.equal(getContractId(schema), 'sprout://contracts/decl-first');
});

void test('defineContract rejects an id that is not a literal versionless contract id', () => {
    const schema = z.object({}).strict();

    assert.throws(() => defineContract('decl-relative', schema));
    assert.throws(() => defineContract('sprout://contracts/decl/v1/thing', schema));
    assert.throws(() => defineContract('sprout://contracts/${decl}', schema));
});

void test('defineContract rejects a value that is not a Zod schema', () => {
    assert.throws(
        () => defineContract(
            'sprout://contracts/decl-not-zod',
            {} as unknown as z.ZodType,
        ),
        /must be a Zod schema/u,
    );
});

void test('getSchemas collects declared schemas from a module namespace', () => {
    const First = defineContract('sprout://contracts/decl-ns-b', z.object({}).strict());
    const Second = defineContract('sprout://contracts/decl-ns-a', z.string());
    const namespace = {
        First,
        Second,
        NotAContract: z.object({}).strict(),
        aNumber: 7,
        aFunction: () => undefined,
        nothing: undefined,
    };

    const contracts = getSchemas(namespace);

    // Sorted by id so a barrel's declaration order cannot reorder the catalog.
    assert.deepEqual(contracts.map(({id}) => id), [
        'sprout://contracts/decl-ns-a',
        'sprout://contracts/decl-ns-b',
    ]);
    assert.deepEqual(
        contracts.map(({kind}) => kind),
        ['contract', 'contract'],
    );
    assert.equal(contracts[1]?.schema, First);
    assert.equal(contracts[0]?.schema, Second);
});

void test('getSchemas dedupes a schema re-exported under several names', () => {
    const Schema = defineContract('sprout://contracts/decl-rexport', z.string());

    const contracts = getSchemas({Schema, Alias: Schema, Another: Schema});

    assert.equal(contracts.length, 1);
    assert.equal(contracts[0]?.schema, Schema);
});

void test('getSchemas merges several namespaces', () => {
    const Left = defineContract('sprout://contracts/decl-left', z.string());
    const Right = defineContract('sprout://contracts/decl-right', z.number());

    assert.deepEqual(
        getSchemas({Left}, {Right}, {Left}).map(({id}) => id),
        ['sprout://contracts/decl-left', 'sprout://contracts/decl-right'],
    );
});

void test('getSchemas rejects two different schemas claiming one contract id', () => {
    // Only reachable by bundling two builds of one package into one process; the
    // resulting catalog would be ambiguous, so it fails closed.
    const first = z.object({value: z.string()}).strict();
    const second = z.object({value: z.string()}).strict();
    defineContract('sprout://contracts/decl-conflict', first);
    defineContract('sprout://contracts/decl-conflict', second);

    assert.throws(
        () => getSchemas({first, second}),
        /two different schemas declared as contract "sprout:\/\/contracts\/decl-conflict"/u,
    );
});

void test('getSchemas rejects a non-namespace argument', () => {
    assert.throws(
        () => getSchemas(undefined as unknown as Record<string, unknown>),
        /must be a module namespace object/u,
    );
});

void test('getSchemas ignores a contractRef placeholder', () => {
    const ref = contractRef('sprout://contracts/decl-ref-target');

    assert.equal(getContractId(ref), undefined);
    assert.deepEqual(getSchemas({ref}), []);
});

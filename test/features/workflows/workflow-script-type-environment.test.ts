import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    checkWorkflowScriptCode,
    checkWorkflowScriptExpression,
    createWorkflowScriptTypeEnvironmentDescriptor,
    WorkflowScriptTypeEnvironmentError,
    WORKFLOW_SCRIPT_ENVIRONMENT_VERSION,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const descriptor = createWorkflowScriptTypeEnvironmentDescriptor({
    namedTypes: [
        {name: 'Input', fields: {names: 'Array<string>', optional: 'string | null', mode: '"any" | "selected"'}},
        {name: 'Step', fields: {output: '{count: number}'}},
        {name: 'Steps', fields: {'typed-step': 'Step'}},
    ],
    variables: [{name: 'inputs', type: 'Input'}, {name: 'steps', type: 'Steps'}],
});

void test('JavaScript environments preserve exact fields, native callbacks and null safety', () => {
    assert.equal(WORKFLOW_SCRIPT_ENVIRONMENT_VERSION, 1);
    assert.equal(checkWorkflowScriptExpression('${inputs.names.map(name => name.toUpperCase())}', descriptor).type, 'string[]');
    assert.equal(checkWorkflowScriptExpression('${steps["typed-step"].output.count + 1}', descriptor).type, 'number');
    assert.equal(checkWorkflowScriptExpression('${inputs.optional?.length ?? 0}', descriptor).type, 'number');
    assert.equal(checkWorkflowScriptExpression('${inputs.optional !== null ? inputs.optional.length : 0}', descriptor).type, 'number');
    for (const source of ['${inputs.missing}', '${steps["missing"].output}', '${inputs.optional.length}', '${inputs.names.map(name => name.missing())}']) {
        assert.throws(() => checkWorkflowScriptExpression(source, descriptor), WorkflowScriptTypeEnvironmentError);
    }
});

void test('JavaScript environment identities are stable and reject conflicting or unchecked declarations', () => {
    assert.equal(createWorkflowScriptTypeEnvironmentDescriptor({
        ...descriptor, namedTypes: [...descriptor.namedTypes].reverse(), variables: [...descriptor.variables].reverse(),
    }).digest, descriptor.digest);
    assert.throws(() => checkWorkflowScriptExpression('${inputs.names}', {...descriptor, digest: 'invalid'}), /digest mismatch/u);
    assert.throws(() => createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [{name: 'Input', fields: {count: 'number'}}, {name: 'Input', fields: {count: 'string'}}], variables: [],
    }), /conflicting/u);
    assert.throws(() => createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: [], variables: [{name: 'inputs', type: 'MissingType'}]}), /MissingType/u);
    assert.throws(() => createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: [], variables: [{name: 'inputs', type: 'any'}]}), /any/u);
    const recursive = createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes: [{name: 'Node', fields: {name: 'string', children: 'Node[]'}}], variables: [{name: 'inputs', type: 'Node'}],
    });
    assert.equal(checkWorkflowScriptExpression('${inputs.children.map(child => child.name)}', recursive).type, 'string[]');
});

void test('code blocks infer their local inputs from with and validate every return against outputSchema', () => {
    const source = 'return [...new Set(inputs.names)].sort();';
    assert.equal(checkWorkflowScriptCode(source, descriptor, 'string[]', '{names: inputs.names}').type, 'string[]');
    assert.throws(() => checkWorkflowScriptCode('return inputs.optional;', descriptor, 'string[]', '{names: inputs.names}'), /optional/u);
    assert.throws(() => checkWorkflowScriptCode('return inputs.names.length;', descriptor, 'string[]', '{names: inputs.names}'), /not assignable/u);
    assert.throws(() => checkWorkflowScriptCode('if (inputs.names.length) return inputs.names;', descriptor, 'string[]', '{names: inputs.names}'), /return/u);
    assert.throws(() => checkWorkflowScriptCode('return inputs.names.map(name => name.nonexistent);', descriptor, 'string[]', '{names: inputs.names}'), /nonexistent/u);
});

void test('JavaScript rejects casts, suppression comments and unchecked JSON properties', () => {
    for (const source of ['${inputs as any}', '${Object.fromEntries([])}', '${String(JSON.parse("{}").value)}', '${/* @ts-ignore */ inputs.missing}', '${inputs.optional!}']) {
        assert.throws(() => checkWorkflowScriptExpression(source, descriptor), WorkflowScriptTypeEnvironmentError);
    }
    assert.throws(() => checkWorkflowScriptCode('/** @type {any} */ const item = inputs; return item;', descriptor, 'string'), /directives/u);
});

void test('plain JavaScript can safely narrow parsed JSON and include type-like text in strings', () => {
    assert.equal(checkWorkflowScriptExpression('${JSON.parse("{}")}', descriptor).type, 'unknown');
    assert.equal(checkWorkflowScriptCode('const parsed = JSON.parse(inputs.text); if (!Array.isArray(parsed) || !parsed.every(item => typeof item === "string")) throw new Error("Expected strings"); return parsed;', descriptor, 'string[]', '{text: JSON.stringify(["ready"])}').type, 'string[]');
    assert.equal(checkWorkflowScriptExpression('${"@ts-ignore"}', descriptor).type, '"@ts-ignore"');
    assert.equal(checkWorkflowScriptExpression('${new Array("first", "second").sort()}', descriptor).type, 'string[]');
    assert.equal(checkWorkflowScriptCode('const parsed = JSON.parse(inputs.text); if (typeof parsed !== "string") throw new Error("Expected a string"); return parsed;', descriptor, 'string', '{text: JSON.stringify("ready")}').type, 'string');
});

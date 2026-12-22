import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {FeatureBenchInstance} from '../src/contracts';
import {deterministicUuidV4, featureBenchDocuments, featureBenchTask} from '../src/task-adapter';

void test('FeatureBench statements become deterministic structured Sprout tasks', () => {
    const instance = fixture(`\r\n# Add retries\r\n\r\n## Requirements\r\n- Retry twice\r\n- Preserve errors\r\n\r\n## Acceptance criteria\r\n1. A transient failure succeeds\r\n\r\n## Constraints\r\nNo public API changes\r\n`);
    const first = featureBenchTask(instance, 'a'.repeat(64));
    const second = featureBenchTask(instance, 'a'.repeat(64));

    assert.deepEqual(first, second);
    assert.equal(first.title, 'Add retries');
    assert.equal(first.description.includes('\r'), false);
    assert.deepEqual(first.requirements.map(({text}) => text), ['Retry twice', 'Preserve errors']);
    assert.deepEqual(first.acceptanceCriteria.map(({description}) => description), [
        'A transient failure succeeds',
    ]);
    assert.deepEqual(first.constraints.map(({text}) => text), ['No public API changes']);
});

void test('unstructured statements retain the full statement and receive one fallback criterion', () => {
    const task = featureBenchTask(fixture('Fix the cache invalidation behavior.\nKeep compatibility.'), 'b'.repeat(64));

    assert.equal(task.description, 'Fix the cache invalidation behavior.\nKeep compatibility.');
    assert.equal(task.acceptanceCriteria.length, 1);
    assert.match(task.acceptanceCriteria[0]?.description ?? '', /complete behavior/u);
});

void test('FeatureBench bold section labels produce a useful title and structured fields', () => {
    const task = featureBenchTask(fixture(`## Task
**Task Statement: Python Package Metadata Processing**

**Core Functionalities:**
- Parse package metadata

**Main Features & Requirements:**
- Preserve compatibility

**Key Challenges:**
- Handle malformed input`), 'c'.repeat(64));

    assert.equal(task.title, 'Python Package Metadata Processing');
    assert.deepEqual(task.requirements.map(({text}) => text), [
        'Parse package metadata', 'Preserve compatibility',
    ]);
    assert.deepEqual(task.constraints.map(({text}) => text), ['Handle malformed input']);
});

void test('interface specifications stay canonical without duplicating them into requirements', () => {
    const instance = fixture(`**Core Functionalities:**
- Implement the parser

## Interface Descriptions

### Interface Description 1
- Exact implementation detail`);
    const task = featureBenchTask(instance, 'f'.repeat(64));

    assert.deepEqual(task.requirements.map(({text}) => text), ['Implement the parser']);
    assert.match(featureBenchDocuments(instance)[0]?.content ?? '', /Exact implementation detail/u);
});

void test('deterministic IDs are UUID v4 values', () => {
    assert.match(
        deterministicUuidV4('featurebench'),
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
});

void test('long statements are bounded in Task and preserved in the planning document', () => {
    const omittedContract = 'REQUIRED_INTERFACE_CONTRACT';
    const statement = `Start\n${'middle '.repeat(4_000)}${omittedContract}${'middle '.repeat(4_000)}\nExact interface at the end`;
    const instance = fixture(statement);
    const task = featureBenchTask(instance, 'd'.repeat(64));
    const documents = featureBenchDocuments(instance);

    assert.equal(task.description.length <= 32_768, true);
    assert.match(task.description, /omitted canonical FeatureBench content/iu);
    assert.equal(task.description.includes(omittedContract), false);
    assert.equal(task.constraints.some(({text}) => text.includes(omittedContract)), true);
    assert.equal(task.constraints.every(({text}) => text.length <= 4_000), true);
    assert.equal(documents[0]?.content, statement);
});

void test('large structured sections are packed without dropping their content', () => {
    const items = Array.from({length: 150}, (_, index) => `- Requirement ${index}`).join('\n');
    const task = featureBenchTask(fixture(`## Requirements\n${items}`), 'e'.repeat(64));

    assert.equal(task.requirements.length <= 128, true);
    assert.match(task.requirements.at(-1)?.text ?? '', /Requirement 149/u);
});

function fixture(problemStatement: string): FeatureBenchInstance {
    return {
        instance_id: 'owner__repo-1-lv1',
        problem_statement: problemStatement,
        image_name: 'featurebench/example:latest',
        level: 1,
        repo: 'owner/repo',
        FAIL_TO_PASS: [],
        PASS_TO_PASS: [],
    };
}

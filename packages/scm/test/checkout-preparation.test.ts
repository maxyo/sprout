import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    ScmWorkspacePreparationInputSchema,
} from '../src/contracts/schema-workflow-tool-inputs';
import {
    ScmCheckoutSchema,
    StorageCheckoutResultSchema,
} from '../src/contracts/schema-primitives';

const BINDING = `sha256:${'a'.repeat(64)}`;
const BASE_SHA = 'b'.repeat(40);

const SOURCE = {
    repository: {
        provider: 'gitlab',
        externalId: '42',
        path: 'group/service',
    },
    repositoryUrl: 'https://gitlab.example/group/service.git',
    base: {ref: 'main', sha: BASE_SHA},
    head: {ref: 'sprout/task-1', sha: BASE_SHA},
    connectionBindingRef: BINDING,
};

const CHECKOUT = StorageCheckoutResultSchema.parse({
    storage: {
        id: '0f3f7a12-8b1c-4a2f-9d33-2a2f1c0f77aa',
        name: 'scm-workspace',
        owner: {kind: 'workflow', id: 'run-1'},
    },
    path: '.',
    repository: SOURCE.repository,
    repositoryUrl: SOURCE.repositoryUrl,
    base: SOURCE.base,
    head: SOURCE.head,
    connectionBindingRef: BINDING,
});

void test('SCM workspace preparation accepts the canonical checkout request', () => {
    const input = {
        workspacePlan: {
            name: 'scm-workspace',
            description: 'Exact read-only SCM review checkout.',
            type: 'docker',
            owner: {kind: 'workflow'},
            path: '.',
        },
        source: SOURCE,
        readOnly: true,
        installDependencies: false,
        meta: {kind: 'review'},
    };

    assert.equal(
        ScmWorkspacePreparationInputSchema.safeParse(input).success,
        true,
    );
    assert.equal(
        ScmWorkspacePreparationInputSchema.safeParse({
            source: SOURCE,
            storage: {
                name: 'scm-workspace',
                description: 'Exact read-only SCM review checkout.',
                type: 'docker',
                owner: {kind: 'workflow'},
            },
        }).success,
        false,
    );
});

void test('SCM checkout requires access mode and accepts arbitrary JSON metadata', () => {
    assert.equal(ScmCheckoutSchema.safeParse(CHECKOUT).success, false);
    assert.equal(ScmCheckoutSchema.safeParse({
        ...CHECKOUT,
        readOnly: true,
        meta: {
            kind: 'planning',
            source: {alias: 'primary', required: true},
        },
    }).success, true);
    assert.equal(ScmCheckoutSchema.safeParse({
        ...CHECKOUT,
        readOnly: true,
        meta: Object.fromEntries(
            Array.from({length: 65}, (_, index) => [`key-${index}`, index]),
        ),
    }).success, true);
});

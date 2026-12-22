import assert from 'node:assert/strict';
import {test} from 'node:test';
import Ajv2020 from 'ajv/dist/2020';
import {z} from '@sprout/sdk/package';
import {ChangeAuthorDraftSchema} from '../src/contracts/schema-develop';

const SHARED_DRAFT = {
    summary: 'Implemented the assigned change.',
    commitMessage: 'Implement assigned change',
    decisions: [],
    verificationNotes: [],
    skipLocalChecks: [],
} as const;

const changeAuthorDraftJsonSchema = z.toJSONSchema(ChangeAuthorDraftSchema, {
    target: 'draft-2020-12',
    io: 'input',
});
const validateChangeAuthorDraft = new Ajv2020({strict: false})
    .compile(changeAuthorDraftJsonSchema as object);

const COMPLETED_DRAFT = {
    ...SHARED_DRAFT,
    completion: {status: 'completed'},
} as const;

const INCOMPLETE_DRAFT = {
    ...SHARED_DRAFT,
    completion: {
        status: 'incomplete',
        unresolved: ['The assigned test could not be implemented.'],
    },
} as const;

void test('change author completion structurally matches unresolved work', () => {
    assert.equal(ChangeAuthorDraftSchema.safeParse(COMPLETED_DRAFT).success, true);
    assert.equal(ChangeAuthorDraftSchema.safeParse(INCOMPLETE_DRAFT).success, true);
    assert.equal(ChangeAuthorDraftSchema.safeParse({
        ...COMPLETED_DRAFT,
        completion: {
            status: 'completed',
            unresolved: ['The assigned test could not be implemented.'],
        },
    }).success, false);
    assert.equal(ChangeAuthorDraftSchema.safeParse({
        ...INCOMPLETE_DRAFT,
        completion: {status: 'incomplete', unresolved: []},
    }).success, false);
    assert.equal(ChangeAuthorDraftSchema.safeParse({
        ...INCOMPLETE_DRAFT,
        completion: {status: 'incomplete'},
    }).success, false);
});

void test('author explicitly reports local skips without relaxing completion or claiming execution', () => {
    const draft = {...COMPLETED_DRAFT, skipLocalChecks: [{check: 'test', reason: 'The CI integration job runs with MySQL.'}]};
    assert.equal(ChangeAuthorDraftSchema.safeParse(draft).success, true);
    assert.equal(validateChangeAuthorDraft(draft), true);
    assert.equal(ChangeAuthorDraftSchema.safeParse({...draft, skipLocalChecks: undefined}).success, false);
    assert.equal(validateChangeAuthorDraft({...draft, skipLocalChecks: undefined}), false);
    assert.equal(ChangeAuthorDraftSchema.safeParse({...draft, skipLocalChecks: [{check: 'test', reason: ''}]}).success, false);
});

void test('generated change author JSON schema keeps its completion union below an object root', () => {
    assert.equal(validateChangeAuthorDraft(COMPLETED_DRAFT), true);
    assert.equal(validateChangeAuthorDraft(INCOMPLETE_DRAFT), true);
    assert.equal(validateChangeAuthorDraft({
        ...COMPLETED_DRAFT,
        completion: {
            status: 'completed',
            unresolved: ['The assigned test could not be implemented.'],
        },
    }), false);
    assert.equal(validateChangeAuthorDraft({
        ...INCOMPLETE_DRAFT,
        completion: {status: 'incomplete', unresolved: []},
    }), false);

    const root = changeAuthorDraftJsonSchema as {
        type?: unknown;
        required?: unknown;
        additionalProperties?: unknown;
        oneOf?: unknown;
        anyOf?: unknown;
        allOf?: unknown;
        properties?: {
            completion?: {
                oneOf?: CompletionBranch[];
                anyOf?: CompletionBranch[];
                allOf?: unknown;
            };
        };
    };
    assert.equal(root.type, 'object');
    assert.deepEqual(
        new Set(root.required as string[]),
        new Set(['summary', 'commitMessage', 'decisions', 'verificationNotes', 'skipLocalChecks', 'completion']),
    );
    assert.equal(root.additionalProperties, false);
    assert.equal(root.oneOf, undefined);
    assert.equal(root.anyOf, undefined);
    assert.equal(root.allOf, undefined);

    const completion = root.properties?.completion;
    assert.ok(completion);
    assert.equal(completion.allOf, undefined);
    const branches = completion.oneOf ?? completion.anyOf ?? [];
    assert.equal(branches.length, 2);
    assert.deepEqual(branches.map((branch) => ({
        status: branch.properties?.status?.const,
        unresolvedRequired: branch.required?.includes('unresolved') ?? false,
        minItems: branch.properties?.unresolved?.minItems,
        maxItems: branch.properties?.unresolved?.maxItems,
    })), [{
        status: 'completed',
        unresolvedRequired: false,
        minItems: undefined,
        maxItems: undefined,
    }, {
        status: 'incomplete',
        unresolvedRequired: true,
        minItems: 1,
        maxItems: 50,
    }]);
});

interface CompletionBranch {
    required?: string[];
    properties?: {
        status?: {const?: string};
        unresolved?: {minItems?: number; maxItems?: number};
    };
}

void test('completed implementation can carry unavailable verification without claiming checks passed', () => {
    const draft = {...COMPLETED_DRAFT,
        verificationNotes: ['Gradle unit tests were unavailable because Java is not installed; run them in CI.']};
    assert.equal(ChangeAuthorDraftSchema.safeParse(draft).success, true);
    assert.equal(validateChangeAuthorDraft(draft), true);
    assert.deepEqual(ChangeAuthorDraftSchema.parse(COMPLETED_DRAFT).verificationNotes, []);
    assert.equal(ChangeAuthorDraftSchema.safeParse({...COMPLETED_DRAFT, verificationNotes: undefined}).success, false);
    assert.equal(ChangeAuthorDraftSchema.safeParse({...draft, verificationNotes: ['']}).success, false);
    assert.equal(ChangeAuthorDraftSchema.safeParse({...draft, completion: {status: 'completed',
        unresolved: ['The spinner is not implemented.']}}).success, false);
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MUTATION_REPORT_CONTRACT_ID,
    MutationReportSchema,
    MutationReportStatusSchema,
} from '@sprout/sdk';
import {
    WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS,
    WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS,
    workflowEngineContractArtifact,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {
    projectWorkflowMutationReport,
} from '../../../src/features/workflows/engine/mutation-report';
import {
    WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
} from '../../../src/features/workflows/engine/workflow-script-type-environment';

const ACTION_REF = {
    actionSetId: '11111111-1111-4111-8111-111111111111',
    actionId: 'invoke',
    toolId: 'post_pull_request_review_comments',
    requestDigest: `sha256:${'ab'.repeat(32)}`,
} as const;

void test('a mutation step that never ran reports skipped with no action', () => {
    for (const execution of [null, undefined]) {
        assert.deepEqual(projectWorkflowMutationReport(execution), {
            status: 'skipped',
            errorCode: null,
            errorMessage: null,
            actionRefs: [],
        });
    }
});

void test('an applied mutation reports its single durable action', () => {
    assert.deepEqual(
        projectWorkflowMutationReport({
            state: 'applied',
            actionRef: ACTION_REF,
            failure: null,
            recovery: null,
        }),
        {
            status: 'applied',
            errorCode: null,
            errorMessage: null,
            actionRefs: [ACTION_REF],
        },
    );
});

void test('a refused mutation carries the stable code and bounded diagnostic', () => {
    assert.deepEqual(
        projectWorkflowMutationReport({
            state: 'not_applied',
            actionRef: ACTION_REF,
            failure: {code: 'stale_head', message: 'The head moved.'},
            recovery: null,
        }),
        {
            status: 'not_applied',
            errorCode: 'stale_head',
            errorMessage: 'The head moved.',
            actionRefs: [ACTION_REF],
        },
    );
});

void test('a refusal before any durable action reports no action reference', () => {
    const report = projectWorkflowMutationReport({
        state: 'not_applied',
        actionRef: null,
        failure: {code: 'validation_failed', message: 'The provider refused.'},
        recovery: null,
    });
    assert.deepEqual(report.actionRefs, []);
    assert.equal(report.status, 'not_applied');
});

void test('an uncertain mutation reports recovery_required without a failure', () => {
    assert.deepEqual(
        projectWorkflowMutationReport({
            state: 'recovery_required',
            actionRef: ACTION_REF,
            failure: null,
            recovery: {authoritativeLookup: 'GET /notes'},
        }),
        {
            status: 'recovery_required',
            errorCode: null,
            errorMessage: null,
            actionRefs: [ACTION_REF],
        },
    );
});

void test('every projected report satisfies the engine-owned contract', () => {
    const executions = [
        null,
        {state: 'applied', actionRef: ACTION_REF, failure: null, recovery: null},
        {
            state: 'not_applied',
            actionRef: ACTION_REF,
            failure: {code: 'stale_head', message: 'The head moved.'},
            recovery: null,
        },
        {
            state: 'not_applied',
            actionRef: null,
            failure: {code: 'validation_failed', message: 'The provider refused.'},
            recovery: null,
        },
        {
            state: 'recovery_required',
            actionRef: ACTION_REF,
            failure: null,
            recovery: {authoritativeLookup: null},
        },
    ] as const;
    for (const execution of executions) {
        const parsed = MutationReportSchema.safeParse(
            projectWorkflowMutationReport(execution),
        );
        assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
    }
});

void test('the mutation report is an engine-owned contract no package may shadow', () => {
    assert.ok(WORKFLOW_ENGINE_RESERVED_CONTRACT_IDS.includes(MUTATION_REPORT_CONTRACT_ID));
    const artifact = workflowEngineContractArtifact(MUTATION_REPORT_CONTRACT_ID);
    assert.notEqual(artifact, null);
    assert.equal(artifact?.jsonSchema['$id'], MUTATION_REPORT_CONTRACT_ID);
    assert.equal(
        WORKFLOW_ENGINE_STANDALONE_ZOD_SCHEMAS.some(
            ({identity}) => identity.contractId === MUTATION_REPORT_CONTRACT_ID,
        ),
        true,
    );
});

void test('the JavaScript surface of steps.<id>.report names exactly the contract members', () => {
    assert.deepEqual(
        Object.keys(WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS).sort(),
        Object.keys(MutationReportSchema.shape).sort(),
    );
    assert.deepEqual(
        [...MutationReportStatusSchema.options].sort(),
        ['applied', 'not_applied', 'recovery_required', 'skipped'],
    );
});

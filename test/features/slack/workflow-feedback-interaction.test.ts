import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {TeamModulePolicyService} from '../../../src/features/modules/team-module-policy.service';
import type {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog';
import type {WorkflowEngineLaunchService} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowQuestionSetService} from '../../../src/features/workflows/engine/state';
import type {WorkflowRunService} from '../../../src/features/workflows/runtime/workflow-run.service';
import type {WorkflowRunFeedbackService} from '../../../src/features/workflows/runtime/workflow-run-feedback.service';
import {WorkflowInteractionService} from '../../../src/features/channels/core/workflow-interaction.service';
import type {WorkflowRunReportViewService} from '../../../src/features/channels/core/workflow-run-report-view.service';
import {WorkflowRunReportViewSchema, workflowRunReportDigest} from '../../../src/features/channels/core/workflow-run-report';

const TERMINAL_VIEW = WorkflowRunReportViewSchema.parse({
    workflowRunId: 'run-1',
    workflowName: 'develop',
    rootStateScope: 'develop',
    status: 'completed',
    completionSequence: 1,
    revision: 4,
    startedAt: '2026-08-12T10:00:00.000Z',
    finishedAt: '2026-08-12T10:01:00.000Z',
    errorSummary: null,
    pendingPrompt: null,
    totals: {total: 1, completed: 1, failed: 0, active: 0, pending: 0},
    steps: [{
        stateScope: 'develop',
        definitionName: 'develop',
        stepId: 'implement',
        ordinal: 0,
        kind: 'agent',
        status: 'completed',
        attempt: 1,
        durationMs: 60_000,
        errorSummary: null,
    }],
    truncated: false,
    graphUnavailable: false,
});

void test('authorized feedback uses canonical actor and leaves report digest unchanged', async () => {
    const saved: unknown[] = [];
    const reports = {
        async build(input: unknown) {
            assert.deepEqual(input, {workflowRunId: 'run-1', requesterUserId: 'canonical-1'});
            return TERMINAL_VIEW;
        },
    } as WorkflowRunReportViewService;
    const service = interaction(reports, {
        async save(input: unknown) {
            saved.push(input);
            return input;
        },
    } as WorkflowRunFeedbackService);
    const digestBefore = workflowRunReportDigest(TERMINAL_VIEW);

    assert.equal(await service.submitRunFeedback('U-SLACK', {
        workflowRunId: 'run-1',
        rating: 'negative',
    }), 'saved');
    assert.deepEqual(saved, [{
        workflowRunId: 'run-1',
        actorUserId: 'canonical-1',
        rating: 'negative',
    }]);
    assert.equal(workflowRunReportDigest(TERMINAL_VIEW), digestBefore);
});

void test('feedback is denied by report ACL and rejected for active runs', async () => {
    const saved: unknown[] = [];
    const feedback = {async save(input: unknown) { saved.push(input); return input; }} as WorkflowRunFeedbackService;
    assert.equal(await interaction({
        async build() { return null; },
    } as unknown as WorkflowRunReportViewService, feedback)
        .submitRunFeedback('U-SLACK', {workflowRunId: 'run-1', rating: 'positive'}), 'not_accessible');
    assert.equal(await interaction({
        async build() { return {...TERMINAL_VIEW, status: 'running', finishedAt: null}; },
    } as unknown as WorkflowRunReportViewService, feedback)
        .submitRunFeedback('U-SLACK', {workflowRunId: 'run-1', rating: 'positive'}), 'not_terminal');
    assert.equal(await interaction({
        async build() {
            return {
                ...TERMINAL_VIEW,
                status: 'recovery_required',
                recovery: {
                    reason: 'Check the external system.',
                    actionId: null,
                    reconciliationRequired: true,
                    authoritativeLookup: null,
                },
            };
        },
    } as unknown as WorkflowRunReportViewService, feedback)
        .submitRunFeedback('U-SLACK', {workflowRunId: 'run-1', rating: 'positive'}), 'not_terminal');
    assert.deepEqual(saved, []);
});

function interaction(
    reports: WorkflowRunReportViewService,
    feedback: WorkflowRunFeedbackService,
): WorkflowInteractionService {
    return new WorkflowInteractionService(
        {
            async getOrCreateCanonical() { return {userId: 'canonical-1'}; },
        } as unknown as UserService,
        {} as WorkflowRunService,
        {} as WorkflowCatalogRegistryService,
        {} as WorkflowEngineLaunchService,
        {} as TeamModulePolicyService,
        {} as WorkflowQuestionSetService,
        reports,
        feedback,
    );
}

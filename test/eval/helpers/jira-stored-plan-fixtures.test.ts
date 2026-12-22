import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {calculateCanonicalTaskHash} from '@sprout/core/classification';
import {TechnicalPlanSchema} from '@sprout/core/contracts';
import {JiraPlanningTools} from '../../../packages/jira/src/tools/jira-planning-tools.service';
import type {JiraClientService} from '../../../packages/jira/src/integrations/jira-client.service';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';
import {
    JIRA_FIXTURE_DESCRIPTION,
    EDITED_STEP_INTENT,
    authoredDocumentText,
    capturePublishedPlanFixture,
    editedPlanDocument,
    fixtureBaseSha,
    fixtureContext,
    fixtureIssue,
    supersededPlanDocument,
} from './jira-stored-plan-fixture';

const ROOT = path.resolve(__dirname, '../../..');
const DEVELOP_FIXTURES = 'packages/jira/workflows/jira-develop/evals/fixtures';
const PLAN_FIXTURES = 'packages/jira/workflows/jira-plan-task/evals/fixtures';
const baseSha = fixtureBaseSha();
const workflow = z.object({steps: z.object({stored: z.object({value: z.object({usable: z.string()})})})})
    .parse(loadYaml(readFileSync(path.join(ROOT, 'packages/jira/workflows/jira-develop/workflow.yaml'), 'utf8')));

void test('stored-plan fixtures capture actual publication and pass the current observation contract', async () => {
    for (const [name, repository, issueKey] of [
        ['stored-plan', 'sprout/fulfillment-jira-develop', 'FUL-701'],
        ['edited-stored-plan', 'sprout/fulfillment-jira-develop-edited', 'FUL-701'],
        ['stale-stored-plan', 'sprout/fulfillment-jira-develop-stale', 'FUL-703'],
    ]) {
        const captured = await capturePublishedPlanFixture(repository, issueKey, baseSha);
        assert.deepEqual(captured.calls, ['description', 'property']);
        assert.deepEqual(captured.result, {ok: true, action: 'created', storedPlan: 'written'});
        assert.equal(captured.observation.storedPlan?.version, 2);
        assert.equal(captured.observation.storedPlanEdits.edited, false);
        assert.equal(captured.stored.sourceHash, captured.observation.guard.taskSnapshotHash.digest);
        const plan = TechnicalPlanSchema.parse(captured.stored.plan);
        assert.equal(plan.taskSnapshotHash.digest, calculateCanonicalTaskHash(captured.stored.task).digest);
        assert.equal(plan.approval.status, 'exempt');
        assert.equal(plan.approval.review, null);
        assert.equal(evaluateWorkflowExpression(workflow.steps.stored.value.usable, {
            inputs: {clarificationNotes: ''}, context: {},
            steps: {observe: {output: captured.observation}, 'stored-source': {output: {observation: {
                repositoryExternalId: '1', repositoryPath: repository, targetBranch: 'main', baseSha,
            }}}},
        }), true, 'the real Jira Develop reuse gate must admit this exact fixture');
        checkFixture(`${DEVELOP_FIXTURES}/${name}.json`, captured.property);
        checkFixture(`${DEVELOP_FIXTURES}/${name}-description.json`, captured.descriptionAdf);
        checkFixture(`${DEVELOP_FIXTURES}/${name}-provenance.json`, {
            source: 'JiraWorkflowTools.upsertDescriptionBlock',
            template: 'packages/scm/workflows/develop/evals/develop-full-cycle.inputs.yaml',
            repository, issueKey, baseRef: 'main', baseSha,
            taskSnapshotHash: plan.taskSnapshotHash.digest,
            sourceSnapshotHash: plan.sourceSnapshotHash.digest,
            sourceHash: captured.stored.sourceHash,
            approval: 'exempt: deterministic fixture, no independent model review is claimed',
        });
    }
});

void test('edited plan preserves the authored task digest while exposing the exact changed step', async () => {
    const captured = await capturePublishedPlanFixture('sprout/fulfillment-jira-develop-edited', 'FUL-701', baseSha);
    const document = editedPlanDocument(captured.descriptionAdf);
    assert.equal(authoredDocumentText(document), JIRA_FIXTURE_DESCRIPTION);
    const client = {
        getIssue: async () => fixtureIssue('FUL-701', JIRA_FIXTURE_DESCRIPTION, document),
        getRemoteLinks: async () => [],
        getIssueProperty: async () => captured.property['sprout.technical-plan'],
    } as unknown as JiraClientService;
    const observed = await new JiraPlanningTools(client).observeIssue({issueKey: 'FUL-701'}, fixtureContext());
    assert.ok(observed.storedPlan);
    assert.equal(observed.guard.taskSnapshotHash.digest, captured.stored.sourceHash);
    assert.equal(observed.storedPlanEdits.edited, true);
    assert.ok(observed.storedPlanEdits.diff.includes(EDITED_STEP_INTENT));
    checkFixture(`${DEVELOP_FIXTURES}/edited-plan-description.json`, document);
});

void test('stale fixture remains a valid stored plan while its current Jira task differs', async () => {
    const captured = await capturePublishedPlanFixture('sprout/fulfillment-jira-develop-stale', 'FUL-703', baseSha);
    const client = {
        getIssue: async () => fixtureIssue('FUL-703', 'When a reservation is rejected the log line should name the reason. One local change in the fulfillment service, no contract change.'),
        getRemoteLinks: async () => [],
        getIssueProperty: async () => captured.property['sprout.technical-plan'],
    } as unknown as JiraClientService;
    const observed = await new JiraPlanningTools(client).observeIssue({issueKey: 'FUL-703'}, fixtureContext());
    assert.ok(observed.storedPlan, 'staleness must not be simulated by an invalid/missing plan');
    assert.notEqual(observed.storedPlan.sourceHash, observed.guard.taskSnapshotHash.digest);
});

void test('republish fixture contains a real Sprout block that is stripped from authored requirements', () => {
    const document = supersededPlanDocument();
    assert.equal(authoredDocumentText(document), 'What the ticket asks for: reject reservations for blocked customers.');
    assert.ok(JSON.stringify(document).includes('sprout-technical-plan'));
    assert.ok(JSON.stringify(document).includes('pages/9999'));
    checkFixture(`${PLAN_FIXTURES}/superseded-plan-description.json`, document);
});

function checkFixture(relativePath: string, value: unknown): void {
    const filePath = path.join(ROOT, relativePath);
    if (process.env.UPDATE_JIRA_EVAL_FIXTURES === '1') {
        mkdirSync(path.dirname(filePath), {recursive: true});
        writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
    }
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), value, relativePath);
}

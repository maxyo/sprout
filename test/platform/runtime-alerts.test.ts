import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import yaml from 'js-yaml';

type AlertRuleFile = {
  spec?: {
    groups?: Array<{
      rules?: Array<{
        alert?: string;
        expr?: string;
        annotations?: {
          runbook_url?: string;
        };
      }>;
    }>;
  };
};

void test('runtime SLI alert pack defines alerts with runbook links for first-party metrics', () => {
  const alertPath = path.resolve(__dirname, '../../deploy/alerts/sprout-runtime-sli.yaml');
  const parsed = yaml.load(readFileSync(alertPath, 'utf8')) as AlertRuleFile;
  const rules = parsed.spec?.groups?.flatMap((group) => group.rules ?? []) ?? [];

  assert.deepEqual(
    rules.map((rule) => rule.alert).sort(),
    [
      'SproutChannelDeliveryFailures',
      'SproutApprovalGrantConsumptionFailures',
      'SproutDbOrWorkerErrors',
      'SproutScheduleRunFailures',
      'SproutTriggerDispatchFailures',
      'SproutWorkflowFailures',
      'SproutWorkflowMetricNameOverflow',
      'SproutWorkflowImprovementFailures',
      'SproutWorkflowRecoveryAttemptFailures',
      'SproutWorkflowRecoveryBudgetExhausted',
      'SproutWorkflowRecoveryQueueOld',
      'SproutWorkflowRecoveryUnpricedUsage',
      'SproutWorkflowRecoveryRequired',
      'SproutWorkflowUnsafeSideEffect',
    ].sort(),
  );

  const runbookAnchors = new Map<string, Set<string>>();
  for (const rule of rules) {
    assert.match(rule.expr ?? '', /agent\.system\.metrics|operation=|workflow_/);
    const runbook = rule.annotations?.runbook_url;
    assert.ok(runbook, `${rule.alert ?? 'unknown alert'} must include runbook_url`);
    const [runbookPath, anchor] = runbook.split('#', 2);
    assert.ok(runbookPath);
    assert.ok(anchor, `${rule.alert ?? 'unknown alert'} must link to a runbook section`);
    const resolvedRunbookPath = path.resolve(__dirname, '../..', runbookPath);
    assert.equal(existsSync(resolvedRunbookPath), true);
    let anchors = runbookAnchors.get(resolvedRunbookPath);
    if (!anchors) {
      const source = readFileSync(resolvedRunbookPath, 'utf8');
      anchors = new Set(
        [...source.matchAll(/^#{1,6}\s+(.+)$/gmu)]
          .map((match) => match[1]?.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/gu, '-') ?? ''),
      );
      runbookAnchors.set(resolvedRunbookPath, anchors);
    }
    assert.equal(anchors.has(anchor), true, `${rule.alert ?? 'unknown alert'} links to a missing #${anchor} runbook section`);
  }
});

void test('workflow recovery dashboard covers spend, recovery, completion, approvals and learning with bounded workflow labels', () => {
  const dashboardPath = path.resolve(__dirname, '../../deploy/dashboards/sprout-workflow-recovery.json');
  const dashboard = JSON.parse(readFileSync(dashboardPath, 'utf8')) as {
    panels?: Array<{title?: string; targets?: Array<{expr?: string}>}>;
    templating?: {list?: Array<{name?: string}>};
  };
  const queries = (dashboard.panels ?? []).flatMap((panel) => panel.targets ?? []).map((target) => target.expr ?? '').join('\n');
  for (const metric of [
    'workflow_llm_estimated_cost_usd_total',
    'workflow_recovery_attempts_total',
    'workflow_recovery_oldest_age_seconds',
    'workflow_recovery_budget_exhaustions_total',
    'workflow_runs_total',
    'workflow_learning_analysis_total',
    'workflow_learning_improvements_total',
    'approval_grant_consumptions_total',
  ]) assert.match(queries, new RegExp(metric, 'u'));
  assert.match(queries, /workflow_name="__dynamic__"/u);
  assert.match(queries, /projection="overflow"/u);
  assert.equal(dashboard.templating?.list?.some((variable) => variable.name === 'workflow_name'), true);
  assert.doesNotMatch(queries, /runId|userId|teamId|error_text/u);
});

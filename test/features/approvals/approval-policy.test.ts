import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  buildApprovalPolicyConfig,
  requiresApprovalForAction,
  type ApprovalPolicyConfig,
} from '../../../src/features/approvals/approval-policy';

void test('approval policy implements approvals-for-all mode', () => {
  const policy = policyConfig('approvals_for_all', 'normal');

  assert.deepEqual(requiresApprovalForAction(policy, 'normal'), {
    requiresApproval: true,
    mode: 'approvals_for_all',
    actionLevel: 'normal',
    reason: 'selected mode requires approval for every approval-capable action',
  });
  assert.equal(requiresApprovalForAction(policy, undefined).requiresApproval, false);
});

void test('approval policy implements critical-only mode', () => {
  const policy = policyConfig('critical_only', 'normal');

  assert.equal(requiresApprovalForAction(policy, 'normal').requiresApproval, false);
  assert.equal(requiresApprovalForAction(policy, 'critical').requiresApproval, true);
});

void test('critical-only mode still gates critical actions when no minimum no-approval level is set', () => {
  const withoutMinimum = buildApprovalPolicyConfig({
    mode: 'critical_only',
    allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
  });

  assert.equal('minimumNoApprovalLevel' in withoutMinimum, false);
  assert.equal(requiresApprovalForAction(withoutMinimum, 'normal').requiresApproval, false);
  // The mode is a floor: an omitted minimum must not widen it into `full_auto`.
  assert.deepEqual(requiresApprovalForAction(withoutMinimum, 'critical'), {
    requiresApproval: true,
    mode: 'critical_only',
    actionLevel: 'critical',
    reason: 'selected mode requires approval for critical actions',
  });
});

void test('critical-only mode gates critical actions even when the minimum no-approval level names critical', () => {
  const permissiveMinimum = policyConfig('critical_only', 'critical');

  assert.equal(requiresApprovalForAction(permissiveMinimum, 'normal').requiresApproval, false);
  assert.equal(requiresApprovalForAction(permissiveMinimum, 'critical').requiresApproval, true);
});

void test('approval policy implements full-auto mode with team minimum no-approval level', () => {
  const normalOnly = policyConfig('full_auto', 'normal');
  const criticalAllowed = policyConfig('full_auto', 'critical');

  assert.equal(requiresApprovalForAction(normalOnly, 'normal').requiresApproval, false);
  assert.equal(requiresApprovalForAction(normalOnly, 'critical').requiresApproval, true);
  assert.equal(requiresApprovalForAction(criticalAllowed, 'critical').requiresApproval, false);
});

void test('approval policy permits every action in full-auto mode when minimum no-approval level is omitted', () => {
  const unrestricted = buildApprovalPolicyConfig({
    mode: 'full_auto',
    allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
  });

  assert.equal(requiresApprovalForAction(unrestricted, 'normal').requiresApproval, false);
  assert.deepEqual(requiresApprovalForAction(unrestricted, 'critical'), {
    requiresApproval: false,
    mode: 'full_auto',
    actionLevel: 'critical',
    reason: 'team policy does not limit actions that can run without approval',
  });
  assert.equal('minimumNoApprovalLevel' in unrestricted, false);
});

void test('approval policy rejects selected modes outside team allowed modes', () => {
  assert.throws(
    () => buildApprovalPolicyConfig({
      mode: 'full_auto',
      allowedModes: ['critical_only', 'approvals_for_all'],
      minimumNoApprovalLevel: 'critical',
    }),
    /approval\.policy\.mode "full_auto" is not allowed/,
  );
});

function policyConfig(
  mode: ApprovalPolicyConfig['mode'],
  minimumNoApprovalLevel: ApprovalPolicyConfig['minimumNoApprovalLevel'],
): ApprovalPolicyConfig {
  return buildApprovalPolicyConfig({
    mode,
    allowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
    minimumNoApprovalLevel,
  });
}

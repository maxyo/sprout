import {z} from 'zod';
import {createHash} from 'node:crypto';
import type {ApprovalLevel} from '@sprout/sdk';

export const ApprovalPolicyModeSchema = z.enum(['full_auto', 'critical_only', 'approvals_for_all']);
export const ApprovalActionLevelSchema = z.enum(['normal', 'critical']);

export type ApprovalPolicyMode = z.infer<typeof ApprovalPolicyModeSchema>;
export type ApprovalActionLevel = z.infer<typeof ApprovalActionLevelSchema>;

export const APPROVAL_POLICY_MODES = ApprovalPolicyModeSchema.options;
export const APPROVAL_ACTION_LEVELS = ApprovalActionLevelSchema.options;

export const ApprovalPolicyConfigSchema = z.object({
    mode: ApprovalPolicyModeSchema,
    allowedModes: z.array(ApprovalPolicyModeSchema)
        .min(1)
        .max(ApprovalPolicyModeSchema.options.length)
        .refine((modes) => new Set(modes).size === modes.length, 'approval policy modes must be unique'),
    minimumNoApprovalLevel: ApprovalActionLevelSchema.optional(),
}).strict();

export type ApprovalPolicyConfig = z.infer<typeof ApprovalPolicyConfigSchema>;

export const DEFAULT_APPROVAL_POLICY_CONFIG: ApprovalPolicyConfig = {
    mode: 'approvals_for_all',
    allowedModes: [...APPROVAL_POLICY_MODES],
};

export type ApprovalRequirementDecision = {
    requiresApproval: boolean;
    mode: ApprovalPolicyMode;
    actionLevel: ApprovalActionLevel | 'none';
    reason: string;
};

export function parseApprovalPolicyMode(value: string, key = 'approval.policy.mode'): ApprovalPolicyMode {
    const parsed = ApprovalPolicyModeSchema.safeParse(value.trim());
    if (!parsed.success) {
        throw new Error(`${key} must be one of: ${APPROVAL_POLICY_MODES.join(', ')}.`);
    }
    return parsed.data;
}

export function parseApprovalActionLevel(value: string, key = 'approval.policy.minimumNoApprovalLevel'): ApprovalActionLevel {
    const parsed = ApprovalActionLevelSchema.safeParse(value.trim());
    if (!parsed.success) {
        throw new Error(`${key} must be one of: ${APPROVAL_ACTION_LEVELS.join(', ')}.`);
    }
    return parsed.data;
}

export function parseApprovalPolicyModes(value: string, key = 'approval.policy.allowedModes'): ApprovalPolicyMode[] {
    const entries = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    const unique = new Set<ApprovalPolicyMode>();
    for (const entry of entries) {
        unique.add(parseApprovalPolicyMode(entry, key));
    }
    return [...unique];
}

export function buildApprovalPolicyConfig(input: {
    mode: ApprovalPolicyMode;
    allowedModes: readonly ApprovalPolicyMode[];
    minimumNoApprovalLevel?: ApprovalActionLevel;
}): ApprovalPolicyConfig {
    const parsed = ApprovalPolicyConfigSchema.safeParse({
        mode: input.mode,
        allowedModes: [...input.allowedModes],
        ...(input.minimumNoApprovalLevel === undefined
            ? {}
            : {minimumNoApprovalLevel: input.minimumNoApprovalLevel}),
    });
    if (!parsed.success) {
        throw new Error(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    if (!parsed.data.allowedModes.includes(parsed.data.mode)) {
        throw new Error(
            `approval.policy.mode "${parsed.data.mode}" is not allowed by approval.policy.allowedModes `
            + `(${parsed.data.allowedModes.join(', ')}).`,
        );
    }
    return parsed.data;
}

export function requiresApprovalForAction(
    policy: ApprovalPolicyConfig,
    actionLevel: ApprovalLevel | undefined,
): ApprovalRequirementDecision {
    if (!actionLevel) {
        return {
            requiresApproval: false,
            mode: policy.mode,
            actionLevel: 'none',
            reason: 'action has no approval level',
        };
    }
    const level = ApprovalActionLevelSchema.parse(actionLevel);
    if (policy.mode === 'approvals_for_all') {
        return {
            requiresApproval: true,
            mode: policy.mode,
            actionLevel: level,
            reason: 'selected mode requires approval for every approval-capable action',
        };
    }
    // The mode is a floor: `minimumNoApprovalLevel` may only narrow what runs unattended. Reading
    // its absence as "critical may run unattended" made this mode behave exactly like `full_auto`
    // for the one action level it exists to gate.
    if (policy.mode === 'critical_only') {
        if (level === 'critical') {
            return {
                requiresApproval: true,
                mode: policy.mode,
                actionLevel: level,
                reason: 'selected mode requires approval for critical actions',
            };
        }
        return {
            requiresApproval: false,
            mode: policy.mode,
            actionLevel: level,
            reason: 'selected mode permits normal actions without approval',
        };
    }
    if (levelCanRunWithoutApproval(policy.minimumNoApprovalLevel, level)) {
        const minimumNoApprovalLevel = policy.minimumNoApprovalLevel;
        return {
            requiresApproval: false,
            mode: policy.mode,
            actionLevel: level,
            reason: minimumNoApprovalLevel === undefined
                ? 'team policy does not limit actions that can run without approval'
                : `team minimum no-approval level permits ${level} actions`,
        };
    }
    return {
        requiresApproval: true,
        mode: policy.mode,
        actionLevel: level,
        reason: `action level ${level} exceeds the team minimum no-approval level`,
    };
}

export function intersectApprovalPolicies(
    persisted: ApprovalPolicyConfig,
    current: ApprovalPolicyConfig,
): ApprovalPolicyConfig {
    const persistedPolicy = ApprovalPolicyConfigSchema.parse(persisted);
    const currentPolicy = ApprovalPolicyConfigSchema.parse(current);
    const normal = requiresApprovalForAction(persistedPolicy, 'normal').requiresApproval
        || requiresApprovalForAction(currentPolicy, 'normal').requiresApproval;
    const critical = requiresApprovalForAction(persistedPolicy, 'critical').requiresApproval
        || requiresApprovalForAction(currentPolicy, 'critical').requiresApproval;
    if (normal) return {mode: 'approvals_for_all', allowedModes: ['approvals_for_all']};
    if (critical) return {mode: 'critical_only', allowedModes: ['critical_only'], minimumNoApprovalLevel: 'normal'};
    return {mode: 'full_auto', allowedModes: ['full_auto'], minimumNoApprovalLevel: 'critical'};
}

export function approvalPolicyDigest(policy: ApprovalPolicyConfig, subjectPolicyDigest: string): string {
    const validated = ApprovalPolicyConfigSchema.parse(policy);
    return createHash('sha256').update(stableApprovalPolicyJson({policy: validated, subjectPolicyDigest})).digest('hex');
}

function stableApprovalPolicyJson(value: unknown): string {
    if (value === undefined) return 'null';
    if (Array.isArray(value)) {
        return `[${value.map((entry) => entry === undefined ? 'null' : stableApprovalPolicyJson(entry)).join(',')}]`;
    }
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value)
            .filter(([, child]) => child !== undefined)
            .sort(([left], [right]) => left.localeCompare(right));
        return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableApprovalPolicyJson(child)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function levelCanRunWithoutApproval(
    minimumNoApprovalLevel: ApprovalActionLevel | undefined,
    actionLevel: ApprovalActionLevel,
): boolean {
    return minimumNoApprovalLevel === undefined || levelRank(actionLevel) <= levelRank(minimumNoApprovalLevel);
}

function levelRank(level: ApprovalActionLevel): number {
    return level === 'critical' ? 2 : 1;
}

import {
    EXPECTED_RED_ALIASES,
    type ContractFlags,
    type EvaluationLayer,
    type ExpectedRedMarker,
    type ExpectedRedTarget,
    type ResultClassification,
} from './contracts';

export type CaseOutcome = 'passed' | 'failed' | 'error';

export type ObservedCheckOutcome = Readonly<{
    probe: string;
    layer: EvaluationLayer;
    checkIndex: number;
    kind: string;
    status: 'passed' | 'failed' | 'error' | 'not_applicable';
}>;

export function classifyCaseOutcome(options: {
    outcome: CaseOutcome;
    expectedRed?: ExpectedRedMarker;
    expectedRedTargets?: readonly ExpectedRedTarget[];
    checks?: readonly ObservedCheckOutcome[];
    contractFlags: ContractFlags;
}): ResultClassification {
    if (options.outcome === 'error') return 'failed';
    if (options.expectedRed === undefined) return options.outcome;
    if (options.outcome === 'passed') {
        return everyTargetPassed(options.expectedRedTargets, options.checks)
            ? 'unexpected_green'
            : 'failed';
    }
    if (!failureIsExclusivelyExpected(options.expectedRedTargets, options.checks)) return 'failed';
    const contractItem = EXPECTED_RED_ALIASES[options.expectedRed];
    return options.contractFlags[contractItem] ? 'stale_expected_red' : 'expected_red';
}

function failureIsExclusivelyExpected(
    targets: readonly ExpectedRedTarget[] | undefined,
    checks: readonly ObservedCheckOutcome[] | undefined,
): boolean {
    if (targets === undefined || targets.length === 0 || checks === undefined) return false;
    const observed = observedTargets(targets, checks);
    if (observed === null || observed.some((check) => check.status === 'not_applicable')) return false;
    const failures = checks.filter((check) => check.status === 'failed' || check.status === 'error');
    if (failures.length === 0 || failures.some((check) => check.status === 'error')) return false;
    const targetKeys = new Set(targets.map(targetKey));
    return failures.every((failure) => targetKeys.has(targetKey(failure)));
}

function everyTargetPassed(
    targets: readonly ExpectedRedTarget[] | undefined,
    checks: readonly ObservedCheckOutcome[] | undefined,
): boolean {
    if (targets === undefined || targets.length === 0 || checks === undefined) return false;
    const observed = observedTargets(targets, checks);
    return observed !== null && observed.every((check) => check.status === 'passed');
}

function observedTargets(
    targets: readonly ExpectedRedTarget[],
    checks: readonly ObservedCheckOutcome[],
): ObservedCheckOutcome[] | null {
    const byKey = new Map<string, ObservedCheckOutcome[]>();
    for (const check of checks) {
        const key = targetKey(check);
        byKey.set(key, [...(byKey.get(key) ?? []), check]);
    }
    const observed = targets.map((target) => byKey.get(targetKey(target)) ?? []);
    return observed.every((matches) => matches.length === 1)
        ? observed.flatMap((matches) => matches)
        : null;
}

function targetKey(target: Readonly<{
    probe: string;
    layer: EvaluationLayer;
    checkIndex: number;
    kind: string;
}>): string {
    return JSON.stringify([target.probe, target.layer, target.checkIndex, target.kind]);
}

export function resultCountsAgainstGate(classification: ResultClassification): boolean {
    return classification === 'failed' || classification === 'stale_expected_red';
}

export function resultIsExpectedRed(classification: ResultClassification): boolean {
    return classification === 'expected_red';
}

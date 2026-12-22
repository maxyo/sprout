import type {SproutTask} from './contracts';

export const DEFAULT_PROTECTED_PATHS = ['.git', '.github/workflows', '.gitlab-ci.yml'];

export function planTaskInputs(
    task: SproutTask,
    repository: string,
    documents: Array<{title: string; url: string | null; content: string}> = [],
): Record<string, unknown> {
    return {
        task,
        repository,
        baseRef: 'main',
        documents,
        notes: '',
        repositoryContext: {related: [], gaps: []},
        researchDepth: 'auto',
    };
}

export function reviewedPlanningOutputs(output: unknown): {
    planTask: Record<string, unknown>;
    planReview: Record<string, unknown>;
} {
    const wrapper = requireRecord(output, 'featurebench-plan-and-review output');
    return {
        planTask: requireRecord(wrapper.planTask, 'featurebench plan-task output'),
        planReview: requireRecord(wrapper.planReview, 'featurebench review-plan output'),
    };
}

export function developInputs(
    approvedPlanReview: unknown,
    repository: string,
    branchName: string,
    title: string,
): Record<string, unknown> {
    return {
        approvedPlanReview,
        repository,
        baseRef: 'main',
        branchName,
        change: {title, draft: false, labels: ['featurebench']},
        protectedPaths: DEFAULT_PROTECTED_PATHS,
    };
}

export function reviewInputs(
    task: SproutTask,
    repository: string,
    changeNumber: number,
    approvedPlanReview: unknown,
): Record<string, unknown> {
    const review = requireRecord(approvedPlanReview, 'approved plan review');
    const plan = requireRecord(review.plan, 'approved technical plan');
    return {
        change: {provider: 'gitlab', repository, changeNumber},
        mode: 'diff',
        publication: {maxAdvisoryComments: 20},
        plan: {
            domains: 'auto',
            domainDepths: {},
            key: task.key,
            title: task.title,
            description: task.description,
            task,
            requiredTestCaseIds: collectTestCaseIds(plan),
        },
    };
}

export type ActionableFinding = {
    severity: string;
    title: string;
    description: string;
    path: string | null;
    line: number | null;
};

export function actionableFindings(reviewOutput: unknown): ActionableFinding[] {
    const output = optionalRecord(reviewOutput);
    const review = optionalRecord(output?.review);
    const audit = optionalRecord(review?.audit);
    const findings = Array.isArray(audit?.findings) ? audit.findings : [];
    return findings.flatMap((candidate): ActionableFinding[] => {
        const finding = optionalRecord(candidate);
        if (finding?.disposition !== 'confirmed' || finding.requiresAction !== true) return [];
        if (typeof finding.severity !== 'string'
            || typeof finding.title !== 'string'
            || typeof finding.description !== 'string') return [];
        return [{
            severity: finding.severity,
            title: finding.title,
            description: finding.description,
            path: typeof finding.path === 'string' ? finding.path : null,
            line: typeof finding.line === 'number' && Number.isInteger(finding.line) ? finding.line : null,
        }];
    });
}

export function patchInputs(
    repository: string,
    changeNumber: number,
    findings: ActionableFinding[],
    approvedPlanReview: unknown,
): Record<string, unknown> {
    const paths = new Set<string>();
    for (const finding of findings) if (finding.path !== null) paths.add(finding.path);
    const review = requireRecord(approvedPlanReview, 'approved plan review');
    const plan = requireRecord(review.plan, 'approved technical plan');
    const steps = Array.isArray(plan.steps) ? plan.steps : [];
    for (const candidate of steps) {
        const step = optionalRecord(candidate);
        if (!Array.isArray(step?.affectedPaths)) continue;
        for (const path of step.affectedPaths) if (typeof path === 'string') paths.add(path);
    }
    if (paths.size > 500) throw new Error(`Patch authority contains ${paths.size} paths; maximum is 500`);
    return {
        change: {provider: 'gitlab', repository, changeNumber},
        instructions: formatFindings(findings),
        allowedPaths: [...paths].sort(),
        protectedPaths: DEFAULT_PROTECTED_PATHS,
    };
}

export function planReviewApproved(output: unknown): boolean {
    const review = optionalRecord(output);
    return review?.status === 'approved'
        && review.reasonCode === 'plan_approved'
        && review.nextAction === 'none'
        && review.coverageComplete === true;
}

export function changedPullRequestNumber(output: unknown): number | null {
    const result = optionalRecord(output);
    if (result?.state !== 'changed') return null;
    const change = optionalRecord(result.change);
    const number = change?.pullRequestNumber;
    return typeof number === 'number' && Number.isInteger(number) && number > 0 ? number : null;
}

export function patchApplied(output: unknown): boolean {
    return optionalRecord(output)?.status === 'applied';
}

function formatFindings(findings: ActionableFinding[]): string {
    const instructions = [
        'Resolve exactly the following confirmed code-review findings. Do not make unrelated changes.',
        ...findings.map((finding, index) => {
            const location = finding.path === null
                ? 'Location: repository-wide'
                : `Location: ${finding.path}${finding.line === null ? '' : `:${finding.line}`}`;
            return `${index + 1}. [${finding.severity.toUpperCase()}] ${finding.title}\n${location}\n${finding.description}`;
        }),
    ].join('\n\n');
    if (instructions.length > 32_000) {
        throw new Error(`Patch instructions contain ${instructions.length} characters; maximum is 32000`);
    }
    return instructions;
}

function collectTestCaseIds(plan: Record<string, unknown>): string[] {
    const testing = optionalRecord(plan.testing);
    const cases = Array.isArray(testing?.cases) ? testing.cases : [];
    return cases.flatMap((candidate): string[] => {
        const item = optionalRecord(candidate);
        return typeof item?.id === 'string' ? [item.id] : [];
    }).slice(0, 256);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
    const record = optionalRecord(value);
    if (record === null) throw new Error(`${label} is not an object`);
    return record;
}

function optionalRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

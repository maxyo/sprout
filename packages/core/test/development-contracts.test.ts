import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from '@sprout/sdk/package';
import {
    ChangeRefSchema,
    ChangeSummarySchema,
    ImplementationStageResultSchema,
    PlanReviewDraftSchema,
    TechnicalPlanDraftSchema,
    riskExposure,
} from '../src/contracts';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../src/domain/core-package-contracts';

const STEP = {
    title: 'Add the retry guard',
    description: 'Wrap the publish call in the existing retry helper.',
    dependsOnIndices: [] as number[],
    affectedPaths: ['src/publish.ts'],
    acceptanceCriterionIds: [] as string[],
};

function planDraft(
    overrides: Partial<z.infer<typeof TechnicalPlanDraftSchema>> = {},
): Record<string, unknown> {
    return {
        summary: 'Guard the publish call against transient failures.',
        approach: 'Reuse the existing retry helper rather than adding a second policy.',
        complexityLevel: 'low',
        complexityFactors: [{
            dimension: 'change_surface',
            level: 'low',
            rationale: 'One call site changes.',
            stepIndices: [0],
        }],
        steps: [STEP],
        riskAssessment: 'Retry can mask a permanent failure; bounded attempts keep that visible.',
        risks: [],
        testStrategy: 'One unit test around the retry boundary.',
        testCases: [],
        rolloutStrategy: 'direct',
        rolloutSteps: [],
        rollback: null,
        readinessDepth: 'standard',
        auditFocus: [
            {
                domainRef: {kind: 'standard', domain: 'correctness'},
                depth: 'standard',
                reason: 'The retry boundary changes control flow.',
            },
            {
                domainRef: {kind: 'standard', domain: 'tests'},
                depth: 'standard',
                reason: 'The new branch needs coverage.',
            },
        ],
        questions: [],
        ...overrides,
    };
}

void test('technical plan draft accepts a minimal well-formed plan', () => {
    const parsed = TechnicalPlanDraftSchema.parse(planDraft());
    assert.equal(parsed.steps.length, 1);
    assert.equal(parsed.auditFocus.length, 2);
});

void test('technical plan draft rejects a dangling step index', () => {
    const result = TechnicalPlanDraftSchema.safeParse(planDraft({
        risks: [{
            flag: 'breaking_change',
            customFlag: null,
            description: 'Callers may observe a longer publish latency.',
            likelihood: 'low',
            impact: 'medium',
            mitigation: 'Bound the retry budget.',
            stepIndices: [7],
            auditDomainRefs: [],
        }],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /step index 7 does not resolve/u,
    );
});

void test('technical plan draft rejects a cyclic step graph', () => {
    const result = TechnicalPlanDraftSchema.safeParse(planDraft({
        steps: [
            {...STEP, dependsOnIndices: [1]},
            {...STEP, title: 'Second', dependsOnIndices: [0]},
        ],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /directed acyclic graph/u,
    );
});

void test('technical plan draft requires exactly one risk flag form', () => {
    const both = TechnicalPlanDraftSchema.safeParse(planDraft({
        risks: [{
            flag: 'breaking_change',
            customFlag: 'team:custom',
            description: 'Ambiguous flag.',
            likelihood: 'low',
            impact: 'low',
            mitigation: 'None.',
            stepIndices: [],
            auditDomainRefs: [],
        }],
    }));
    assert.equal(both.success, false);
    assert.match(
        both.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /exactly one of flag and customFlag/u,
    );
});

void test('technical plan draft requires a rationale for a manual-only test case', () => {
    const result = TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{
            title: 'Operator confirms the dashboard',
            level: 'manual',
            objective: 'Prove the dashboard reflects the new field.',
            acceptanceCriterionIds: [],
            riskIndices: [],
            affectedPaths: [],
            stepIndices: [0],
            procedure: 'Open the dashboard and read the field.',
            expectedResult: 'The field shows the published value.',
            automation: 'manual_only',
            manualRationale: '',
        }],
    }));
    assert.equal(result.success, false);
    assert.equal(
        result.error?.issues.some((issue) =>
            issue.path.join('.') === 'testCases.0.manualRationale'
        ),
        true,
    );
});

void test('technical plan draft requires a test case to reference a criterion or a risk', () => {
    const result = TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{
            title: 'Floating case',
            level: 'unit',
            objective: 'Prove nothing in particular.',
            acceptanceCriterionIds: [],
            riskIndices: [],
            affectedPaths: ['test/publish.test.ts'],
            stepIndices: [0],
            procedure: 'Call the function.',
            expectedResult: 'It returns.',
            automation: 'required',
            manualRationale: '',
        }],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /must reference an acceptance criterion or a risk/u,
    );
});

void test('required automated draft cases require a test path and implementation step', () => {
    type RequiredDraftTestCase = Extract<
        z.infer<typeof TechnicalPlanDraftSchema>['testCases'][number],
        {automation: 'required'}
    >;
    const validCase: RequiredDraftTestCase = {
        title: 'Retries are bounded',
        level: 'unit',
        objective: 'Prove the retry helper stops after its configured attempts.',
        acceptanceCriterionIds: ['00000000-0000-4000-8000-000000000000'],
        riskIndices: [],
        affectedPaths: ['test/publish.test.ts'],
        stepIndices: [0],
        procedure: 'Add a unit test for the retry boundary.',
        expectedResult: 'The helper stops after the configured number of attempts.',
        automation: 'required',
        manualRationale: '',
    };
    assert.equal(TechnicalPlanDraftSchema.safeParse(planDraft({testCases: [validCase]})).success, true);

    const missingPath = {...validCase} as Record<string, unknown>;
    delete missingPath.affectedPaths;
    assert.equal(TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [missingPath as unknown as RequiredDraftTestCase],
    })).success, false);

    const missingStep = {...validCase} as Record<string, unknown>;
    delete missingStep.stepIndices;
    assert.equal(TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [missingStep as unknown as RequiredDraftTestCase],
    })).success, false);

    assert.equal(TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{...validCase, affectedPaths: []}],
    })).success, false);
    assert.equal(TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{...validCase, stepIndices: []}],
    })).success, false);
});

void test('draft test paths use the repository-relative path contract', () => {
    const result = TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{
            title: 'Retries are bounded',
            level: 'unit',
            objective: 'Prove the retry helper stops after its configured attempts.',
            acceptanceCriterionIds: ['00000000-0000-4000-8000-000000000000'],
            riskIndices: [],
            affectedPaths: ['../test/publish.test.ts'],
            stepIndices: [0],
            procedure: 'Add a unit test for the retry boundary.',
            expectedResult: 'The helper stops after the configured number of attempts.',
            automation: 'required',
            manualRationale: '',
        }],
    }));
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /repository-relative POSIX path/u,
    );
});

void test('preferred and manual draft cases may leave test paths and steps empty', () => {
    const preferred = TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{
            title: 'Retries are preferred',
            level: 'unit',
            objective: 'Exercise the retry helper when a suitable test already exists.',
            acceptanceCriterionIds: ['00000000-0000-4000-8000-000000000000'],
            riskIndices: [],
            affectedPaths: [],
            stepIndices: [],
            procedure: 'Run the existing retry boundary test.',
            expectedResult: 'The existing test proves the configured retry limit.',
            automation: 'preferred',
            manualRationale: '',
        }],
    }));
    assert.equal(preferred.success, true);

    const manual = TechnicalPlanDraftSchema.safeParse(planDraft({
        testCases: [{
            title: 'Operator confirms the dashboard',
            level: 'manual',
            objective: 'Prove the dashboard reflects the new field.',
            acceptanceCriterionIds: ['00000000-0000-4000-8000-000000000000'],
            riskIndices: [],
            affectedPaths: [],
            stepIndices: [],
            procedure: 'Open the dashboard and read the field.',
            expectedResult: 'The field shows the published value.',
            automation: 'manual_only',
            manualRationale: 'The final visual check requires an operator.',
        }],
    }));
    assert.equal(manual.success, true);
});

void test('required draft test paths and steps retain minItems in JSON schema', () => {
    const jsonSchema = z.toJSONSchema(TechnicalPlanDraftSchema, {
        target: 'draft-2020-12',
        io: 'input',
        cycles: 'ref',
        reused: 'inline',
    }) as Record<string, unknown>;
    const properties = jsonSchema.properties as Record<string, unknown>;
    const testCases = properties.testCases as Record<string, unknown>;
    const items = testCases.items as Record<string, unknown>;
    const variants = items.oneOf as readonly Record<string, unknown>[];
    const requiredVariant = variants.find((variant) => {
        const variantProperties = variant.properties as Record<string, unknown>;
        return (variantProperties.automation as Record<string, unknown>).const === 'required';
    });
    assert.ok(requiredVariant);
    const requiredProperties = requiredVariant.properties as Record<string, unknown>;
    assert.equal((requiredProperties.affectedPaths as Record<string, unknown>).minItems, 1);
    assert.equal((requiredProperties.stepIndices as Record<string, unknown>).minItems, 1);
});

void test('risk exposure is derived from the likelihood and impact matrix', () => {
    assert.equal(riskExposure('high', 'high'), 'high');
    assert.equal(riskExposure('high', 'medium'), 'high');
    assert.equal(riskExposure('medium', 'high'), 'high');
    assert.equal(riskExposure('medium', 'medium'), 'medium');
    assert.equal(riskExposure('high', 'low'), 'medium');
    assert.equal(riskExposure('low', 'high'), 'medium');
    assert.equal(riskExposure('low', 'medium'), 'low');
    assert.equal(riskExposure('low', 'low'), 'low');
});

void test('plan review draft cannot approve a plan carrying a blocking finding', () => {
    const result = PlanReviewDraftSchema.safeParse({
        summary: 'The plan omits the migration step.',
        approvable: true,
        findings: [{
            category: 'steps',
            severity: 'blocking',
            summary: 'No migration step.',
            detail: 'The schema change has no accompanying migration.',
            remediation: 'Add a migration step before the write path change.',
            stepIndices: [],
        }],
        uncoveredAcceptanceCriterionIds: [],
        missingAuditDomainRefs: [],
        assessedComplexityLevel: 'medium',
        coverageComplete: true,
    });
    assert.equal(result.success, false);
    assert.match(
        result.error?.issues.map((issue) => issue.message).join('\n') ?? '',
        /approvable plan must have no blocking finding/u,
    );
});

void test('implementation stage result discriminates on its exact state', () => {
    const blocked = ImplementationStageResultSchema.parse({
        state: 'blocked',
        revision: {
            kind: 'git',
            repository: {
                kind: 'sprout_storage',
                storageId: '0f3f7a12-8b1c-4a2f-9d33-2a2f1c0f77aa',
            },
            commitSha: 'a'.repeat(40),
        },
        blockers: [{
            reasonCode: 'scope_violation',
            detail: 'The change touched a file outside the approved plan scope.',
            paths: ['src/unrelated.ts'],
        }],
    });
    assert.equal(blocked.state, 'blocked');

    const missingBlockers = ImplementationStageResultSchema.safeParse({
        state: 'blocked',
        revision: {
            kind: 'git',
            repository: {
                kind: 'sprout_storage',
                storageId: '0f3f7a12-8b1c-4a2f-9d33-2a2f1c0f77aa',
            },
            commitSha: 'a'.repeat(40),
        },
        blockers: [],
    });
    assert.equal(missingBlockers.success, false);
});

void test('change evidence rejects semantically contradictory values', () => {
    assert.equal(ChangeRefSchema.safeParse({
        provider: 'gitlab',
        repositoryPath: 'group/service',
        sourceBranch: 'sprout/task-1',
        targetBranch: 'main',
        headSha: 'a'.repeat(40),
        baseSha: 'a'.repeat(40),
        pullRequestNumber: 7,
        webUrl: null,
    }).success, false);

    assert.equal(ChangeSummarySchema.safeParse({
        files: [{
            path: 'src/publish.ts',
            status: 'modified',
            insertions: 4,
            deletions: 1,
        }],
        filesTruncated: false,
        totalFiles: 2,
        totalInsertions: 4,
        totalDeletions: 1,
    }).success, false);
});

void test('the approval decision travels inside the plan, not beside it', () => {
    assert.equal(
        'sprout://contracts/plan-approval' in CORE_PACKAGE_CONTRACT_SCHEMAS,
        false,
        'the wrapper contract must stay deleted: a plan carries its own decision',
    );
    const schema = CORE_PACKAGE_CONTRACT_SCHEMAS['sprout://contracts/technical-plan'];
    assert.ok(schema, 'sprout://contracts/technical-plan must be registered');
    const jsonSchema = z.toJSONSchema(schema, {
        target: 'draft-2020-12',
        io: 'output',
        cycles: 'ref',
        reused: 'inline',
    }) as {required?: readonly string[]; properties?: Record<string, unknown>};
    assert.ok(jsonSchema.required?.includes('approval'));
    assert.ok(jsonSchema.properties?.approval);
    // The review never carries the plan back: that pair would either recurse or
    // store a second copy of every plan inside itself.
    const review = CORE_PACKAGE_CONTRACT_SCHEMAS['sprout://contracts/plan-review'];
    assert.ok(review);
    const reviewSchema = z.toJSONSchema(review, {
        target: 'draft-2020-12',
        io: 'output',
        cycles: 'ref',
        reused: 'inline',
    }) as {properties?: Record<string, unknown>};
    assert.equal('plan' in (reviewSchema.properties ?? {}), false);
    assert.equal('task' in (reviewSchema.properties ?? {}), false);
});

void test('every model-facing draft contract declares all properties required', () => {
    for (const contractId of [
        'sprout://contracts/technical-plan-draft',
        'sprout://contracts/plan-review-draft',
    ] as const) {
        const schema = CORE_PACKAGE_CONTRACT_SCHEMAS[contractId];
        assert.ok(schema, `${contractId} must be registered`);
        const jsonSchema = z.toJSONSchema(schema, {
            target: 'draft-2020-12',
            io: 'input',
            cycles: 'ref',
            reused: 'inline',
        });
        const optional = findOptionalProperty(jsonSchema, []);
        assert.equal(
            optional,
            null,
            `${contractId} must not declare optional property "${optional ?? ''}"`,
        );
    }
});

function findOptionalProperty(schema: unknown, path: readonly string[]): string | null {
    if (Array.isArray(schema)) {
        for (const entry of schema) {
            const optional = findOptionalProperty(entry, path);
            if (optional !== null) return optional;
        }
        return null;
    }
    if (typeof schema !== 'object' || schema === null) return null;
    const record = schema as Record<string, unknown>;
    const properties = record.properties;
    if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
        const required = new Set(
            Array.isArray(record.required)
                ? record.required.filter((name): name is string => typeof name === 'string')
                : [],
        );
        for (const key of Object.keys(properties)) {
            if (!required.has(key)) return [...path, key].join('.');
        }
        for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
            const optional = findOptionalProperty(value, [...path, key]);
            if (optional !== null) return optional;
        }
    }
    for (const [key, value] of Object.entries(record)) {
        if (key === 'properties' || key === 'required' || key === 'enum' || key === 'const') {
            continue;
        }
        const optional = findOptionalProperty(value, path);
        if (optional !== null) return optional;
    }
    return null;
}

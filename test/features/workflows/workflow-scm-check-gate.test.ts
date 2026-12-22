import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression} from '../../../src/features/workflows/engine/expression';

const definition = z.object({steps: z.object({
    'commit-gate': z.object({select: z.array(z.object({
        when: z.string().optional(),
        value: z.object({commit: z.boolean(), blockers: z.array(z.object({
            reasonCode: z.string(),
            detail: z.string(),
            paths: z.union([z.array(z.string()), z.string()]),
        }))}),
    }))}),
})}).parse(load(readFileSync(path.resolve(__dirname,
    '../../../packages/scm/workflows/shared/validate-scm-change/workflow.yaml'), 'utf8')));

function gate(statuses: string[], options: {
    truncated?: boolean;
    paths?: string[];
    authorStatus?: 'completed' | 'incomplete';
    unresolved?: string[];
    verificationNotes?: string[];
} = {}) {
    const scope = {
        inputs: {
            author: {verificationNotes: options.verificationNotes ?? [], completion: {
                status: options.authorStatus ?? 'completed',
                ...(options.authorStatus === 'incomplete'
                    ? {unresolved: options.unresolved ?? ['Unresolved implementation work.']}
                    : {}),
            }},
            protectedPaths: ['secrets'],
        },
        steps: {
            checks: {output: {report: {results: statuses.map(status => ({status,
                check: 'build',
            }))}}},
            diff: {output: {diff: {errors: [], filesTruncated: options.truncated ?? false,
                patchBudgetExhausted: false, files: [], totalFiles: 1}}},
            'authority-paths': {output: {visiblePaths: options.paths ?? ['src/handler.ts'], allowedPaths: ['src']}},
        },
    };
    const result = definition.steps['commit-gate'].select.find(row =>
        row.when === undefined || evaluateWorkflowExpression(row.when, scope) === true);
    assert.ok(result);
    return {
        ...result.value,
        blockers: result.value.blockers.map((blocker) => ({
            ...blocker,
            detail: evaluateValue(blocker.detail, scope),
            paths: Array.isArray(blocker.paths)
                ? blocker.paths
                : evaluateWorkflowExpression(blocker.paths, scope),
        })),
    };
}

function evaluateValue(value: string, scope: Record<string, unknown>): string {
    return value.startsWith('${')
        ? String(evaluateWorkflowExpression(value, scope))
        : value;
}

void test('publication preserves local check failures for CI while rejecting unsafe changes', () => {
    assert.equal(gate(['passed', 'not_configured']).commit, true);
    assert.equal(gate(['passed', 'failed']).commit, true);
    assert.equal(gate(['not_configured']).commit, true);
    assert.equal(gate(['passed'], {truncated: true}).commit, false);
    assert.equal(gate(['passed'], {paths: ['secrets/token']}).blockers[0]?.reasonCode, 'protected_path_modified');
    assert.equal(gate(['passed'], {paths: ['other/handler.ts']}).commit, false);
});

void test('a failed local build does not prevent publishing a completed change for CI', () => {
    const result = gate(['failed', 'not_configured', 'passed']);

    assert.equal(result.commit, true);
    assert.deepEqual(result.blockers, []);
});

void test('incomplete gate preserves every unresolved reason before scope checks', () => {
    const result = gate(['passed'], {
        authorStatus: 'incomplete',
        unresolved: ['Missing the required test.', 'The API contract remains unresolved.'],
        paths: ['other/out-of-scope.ts'],
    });

    assert.equal(result.commit, false);
    assert.equal(result.blockers[0]?.reasonCode, 'implementation_incomplete');
    assert.match(result.blockers[0]?.detail ?? '', /Missing the required test\./u);
    assert.match(result.blockers[0]?.detail ?? '', /The API contract remains unresolved\./u);
    assert.deepEqual(result.blockers[0]?.paths, []);
});

void test('incomplete gate bounds long unresolved detail to the blocker contract', () => {
    const result = gate(['passed'], {
        authorStatus: 'incomplete',
        unresolved: ['🙂'.repeat(2_500)],
    });
    const detail = result.blockers[0]?.detail ?? '';

    assert.equal(result.blockers[0]?.reasonCode, 'implementation_incomplete');
    assert.ok(Buffer.byteLength(detail, 'utf8') <= 4_000);
    assert.match(detail, /^The implementation agent left unresolved work:/u);
    assert.ok(detail.endsWith('\n…'));
});

void test('unavailable local checks do not block completed work or hide actual implementation and check failures', () => {
    const verificationNotes = ['The local check runner was unavailable. CI verification remains pending.'];
    assert.equal(gate(['not_configured'], {verificationNotes}).commit, true);
    assert.equal(gate(['failed'], {verificationNotes}).commit, true);
    assert.equal(gate(['not_configured'], {verificationNotes, authorStatus: 'incomplete',
        unresolved: ['The required upload spinner test is not implemented.']}).commit, false);
});

void test('merge request description preserves environmental verification limitations', () => {
    const source = z.object({steps: z.object({'merge-request-plan': z.object({value: z.object({
        request: z.object({description: z.string()}),
    })})})}).parse(load(readFileSync(path.resolve(__dirname,
        '../../../packages/scm/workflows/develop/implement/workflow.yaml'), 'utf8')));
    const description = evaluateWorkflowExpression(source.steps['merge-request-plan'].value.request.description, {
        steps: {'commit-gate': {output: {checks: {results: [{check: 'test', status: 'failed', exitCode: -1}]}}}, author: {output: {summary: 'Compress photos before uploading.', decisions: [],
            completion: {status: 'completed'}, verificationNotes: ['The local check runner was unavailable.']}}},
    });
    assert.equal(typeof description, 'string');
    assert.match(String(description), /npm run test: failed \(exit -1\)/u);
    assert.match(String(description), /Verification limitations[\s\S]*The local check runner was unavailable\./u);
});

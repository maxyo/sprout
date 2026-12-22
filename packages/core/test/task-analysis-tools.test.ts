import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SproutToolContext} from '@sprout/sdk/package';
import {
    TaskAnalysisDiagramCheckResultSchema,
    TaskAnalysisDiagramPlanSchema,
} from '../src/contracts';
import {CoreTaskAnalysisToolService} from '../src/tools/task-analysis/task-analysis-tool.service';
import {GOOD_DIAGRAMS, RICH_PROPOSAL, richAnalysisDraft} from './task-analysis-fixtures';

const CONTEXT = {} as SproutToolContext;

void test('task analysis tools plan and check diagrams through validated inputs', () => {
    const service = new CoreTaskAnalysisToolService();
    const plan = TaskAnalysisDiagramPlanSchema.parse(service.plan({draft: richAnalysisDraft(), proposal: RICH_PROPOSAL}, CONTEXT));
    const request = plan.requests.find(({spec}) => spec.kind === 'context');
    assert.ok(request);
    const result = TaskAnalysisDiagramCheckResultSchema.parse(service.check({
        request,
        draft: {title: 'Контекст', ...GOOD_DIAGRAMS.context, notes: null},
        syntax: {ok: null, error: null},
    }, CONTEXT));
    assert.equal(result.ok, true);
    assert.equal(result.diagram.status, 'code_only');
    assert.throws(() => service.plan({draft: richAnalysisDraft(), proposal: {diagrams: []}}, CONTEXT));
    assert.throws(() => service.check({request, draft: {title: 'x'}, syntax: {ok: true, error: null}}, CONTEXT));
});

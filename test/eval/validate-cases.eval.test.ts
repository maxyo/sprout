import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {
    expandMatrix,
    loadProjectEvalCases,
    type EvalFilters,
} from './runner/case-loader';

const EMPTY_FILTERS: EvalFilters = {
    cases: null,
    agents: null,
    providers: null,
    suites: null,
    includePending: false,
};

void test('project eval catalog loads and expands deterministically without providers', () => {
    const options = {
        centralCasesDir: path.resolve(__dirname, 'cases'),
        workflowCatalogRoot: path.resolve(__dirname, '../../packages'),
        filters: EMPTY_FILTERS,
    };
    const first = loadProjectEvalCases(options);
    const second = loadProjectEvalCases(options);
    assert.ok(first.length > 0, 'project eval catalog must contain cases');
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((evalCase) => evalCase.id)).size, first.length);
    assert.ok(expandMatrix(first).length >= first.length);
});

void test('pending cases are validated by the catalog load but left out of selection', () => {
    const options = {
        centralCasesDir: path.resolve(__dirname, 'cases'),
        workflowCatalogRoot: path.resolve(__dirname, '../../packages'),
        filters: EMPTY_FILTERS,
    };
    // Discovery parses every case file before selection filters anything, so a
    // malformed pending case fails this test exactly as an active one would.
    const active = loadProjectEvalCases(options);
    const all = loadProjectEvalCases({...options, filters: {...EMPTY_FILTERS, includePending: true}});

    assert.equal(active.every((evalCase) => evalCase.status === 'active'), true);
    assert.ok(all.length >= active.length);
    const pending = all.filter((evalCase) => evalCase.status === 'pending');
    assert.equal(all.length - active.length, pending.length);
    // A pending case is a specification, so it has to say what it specifies.
    for (const evalCase of pending) {
        assert.ok(evalCase.description.length > 0);
        assert.ok(evalCase.suites.length > 0, `pending case "${evalCase.id}" must declare a suite`);
    }
});

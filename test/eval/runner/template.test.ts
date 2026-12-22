import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildTrialVars, renderTemplate} from './template';

const IDENTITY = {caseId: 'case-1', subject: 'eval-cli', provider: 'codex', trialIndex: 2};

void test('buildTrialVars materializes unique and resolves var references', () => {
    const vars = buildTrialVars({widgetId: 'w-{{unique}}', plain: 'static'}, IDENTITY);
    assert.match(vars.unique, /^case-1-eval-cli-codex-t2-[0-9a-f]{8}$/);
    assert.equal(vars.widgetId, `w-${vars.unique}`);
    assert.equal(vars.plain, 'static');
});

void test('buildTrialVars produces distinct unique values per call', () => {
    const first = buildTrialVars({}, IDENTITY);
    const second = buildTrialVars({}, IDENTITY);
    assert.notEqual(first.unique, second.unique);
});

void test('renderTemplate substitutes known placeholders and keeps plain text', () => {
    assert.equal(renderTemplate('use {{widgetId}} now', {widgetId: 'w-1'}, 'prompt'), 'use w-1 now');
    assert.equal(renderTemplate('no placeholders', {}, 'prompt'), 'no placeholders');
});

void test('renderTemplate throws on unknown placeholders naming the location', () => {
    assert.throws(
        () => renderTemplate('use {{missing}}', {widgetId: 'w-1'}, 'steps[0].prompt'),
        /Unknown template placeholder \{\{missing\}\} in steps\[0\]\.prompt/,
    );
});

void test('buildTrialVars throws when declared vars reference unknown placeholders', () => {
    assert.throws(
        () => buildTrialVars({widgetId: '{{nope}}'}, IDENTITY),
        /Unknown template placeholder \{\{nope\}\} in vars\.widgetId/,
    );
});

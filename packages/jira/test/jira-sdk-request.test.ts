import assert from 'node:assert/strict';
import test from 'node:test';
import {buildAdfDocument} from '../src/domain/jira-value.utils';
import {toJiraDocument} from '../src/integrations/jira-sdk-request';

void test('toJiraDocument copies readonly ADF into the mutable jira.js contract', () => {
    const source = buildAdfDocument('First\n\nThird');
    const document = toJiraDocument(source);

    assert.deepEqual(document, source);
    assert.notStrictEqual(document.content, source.content);
    assert.notStrictEqual(document.content?.[0], source.content[0]);
    assert.notStrictEqual(document.content?.[0]?.content, source.content[0]?.content);
});

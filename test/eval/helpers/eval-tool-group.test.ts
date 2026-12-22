import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

const EVAL_TOOL_GROUP_PATH = path.resolve(
    __dirname,
    '..',
    'overlay',
    'src',
    'eval',
    'eval-tool.group.ts',
);

void test('EvalToolGroup source marks eval_get_invoice as read-only', () => {
    const source = readFileSync(EVAL_TOOL_GROUP_PATH, 'utf8');

    assert.match(
        source,
        /name:\s*'eval_get_invoice'[\s\S]*?annotations:\s*\{readOnlyHint:\s*true\}/u,
    );
});

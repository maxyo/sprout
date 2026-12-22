import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

function read(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

void test('README documents only configured npm scripts and existing deploy config templates', () => {
  const readme = read('README.md');
  const packageJson = JSON.parse(read('package.json')) as {scripts?: Record<string, string>};
  const scripts = new Set(Object.keys(packageJson.scripts ?? {}));
  const referencedScripts = [...readme.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)].map((match) => match[1]);

  for (const script of referencedScripts) {
    assert.ok(scripts.has(script), `README references missing npm script: ${script}`);
  }

  assert.doesNotMatch(readme, /test:e2e:live/);
  assert.match(readme, /deploy\/config\.example\.json/);
  assert.match(readme, /deploy\/ansible\/deploy\.sh/);
});

void test('README response contracts include current conversation and worker envelope fields', () => {
  const readme = read('README.md');

  assert.match(readme, /Conversation agents/);
  assert.match(readme, /Worker agents/);
  assert.match(readme, /threadTitle/);
  assert.match(readme, /nextStatus/);
  assert.match(readme, /removeSourceBranch/);
  assert.match(readme, /labels/);
  assert.match(readme, /explicit `null`s/);
  assert.doesNotMatch(readme, /transitionStatus/);
});

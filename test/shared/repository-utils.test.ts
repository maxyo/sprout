import assert from 'node:assert/strict';
import {test} from 'node:test';
import {normalizeRepositoryUrl} from '../../src/shared/utils/repository-url.utils';
import {normalizeRepository} from '../../src/shared/utils/repository-normalizer';

void test('normalizeRepository trims URL-style repositories and removes trailing slash and .git suffix', () => {
  assert.equal(
    normalizeRepository(' https://gitlab.example.com/Platform/Sprout.git/ '),
    'platform/sprout',
  );
  assert.equal(
    normalizeRepository(' git@gitlab.example.com:Platform/Sprout.git/ '),
    'platform/sprout',
  );
});

void test('normalizeRepository accepts GitLab web URLs that point inside a project', () => {
  assert.equal(
    normalizeRepository('https://gitlab.example.com/Platform/Sprout/-/merge_requests/17'),
    'platform/sprout',
  );
  assert.equal(
    normalizeRepository('git@gitlab.example.com:Platform/Sprout.git/-/tree/feature-branch'),
    'platform/sprout',
  );
  assert.equal(
    normalizeRepository('https://gitlab.example.com/Platform/Sprout/-/merge_requests/17#note_42'),
    'platform/sprout',
  );
  assert.equal(
    normalizeRepository('git@gitlab.example.com:Platform/Sprout.git?ref=main'),
    'platform/sprout',
  );
});

void test('normalizeRepositoryUrl rewrites cross-host URLs and removes trailing slash', () => {
  assert.equal(
    normalizeRepositoryUrl(
      'https://github.example.com/platform/sprout/',
      'https://gitlab.example.com',
    ),
    'https://gitlab.example.com/platform/sprout',
  );
});

void test('normalizeRepositoryUrl leaves invalid configured URLs untouched after trimming input', () => {
  assert.equal(
    normalizeRepositoryUrl(' https://github.example.com/platform/sprout/ ', 'not a url'),
    'https://github.example.com/platform/sprout/',
  );
});

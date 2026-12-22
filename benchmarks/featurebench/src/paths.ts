import path from 'node:path';

export const BENCHMARK_ROOT = path.resolve(__dirname, '../..');
export const REPOSITORY_ROOT = path.resolve(BENCHMARK_ROOT, '../..');
export const UPSTREAM_ROOT = path.join(BENCHMARK_ROOT, 'upstream');
export const CONFIG_PATH = path.join(BENCHMARK_ROOT, 'config', 'benchmark.json');
export const STATE_ROOT = path.join(BENCHMARK_ROOT, '.state');
export const DATA_ROOT = path.join(STATE_ROOT, 'data');
export const FIXTURES_ROOT = path.join(STATE_ROOT, 'fixtures');
export const SESSIONS_ROOT = path.join(STATE_ROOT, 'sessions');
export const ARTIFACTS_ROOT = path.join(BENCHMARK_ROOT, '.artifacts');
export const GITLAB_CA_PATH = path.join(REPOSITORY_ROOT, 'test', 'eval', 'certs', 'gitlab-stub-ca.crt');

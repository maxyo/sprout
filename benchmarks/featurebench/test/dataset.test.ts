import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FeatureBenchInstanceSchema, type FeatureBenchInstance} from '../src/contracts';
import {normalizeImageName, parseByteSize, runtimeSignature, selectInstances} from '../src/dataset';

void test('runtime signatures normalize images and supported repo settings', () => {
    const signature = runtimeSignature(fixture({
        docker_specs: {
            run_args: {shm_size: '2g', number_once: 3},
            custom_docker_args: [
                '-e FOO=bar',
                '-e HTTP_PROXY=ignored',
                '-ee TEST_FLAG=value with spaces',
            ],
        },
    }));

    assert.equal(signature.imageName, 'docker.io/featurebench/example:latest');
    assert.equal(signature.shmBytes, 2 * 1024 ** 3);
    assert.equal(signature.numberOnce, 3);
    assert.deepEqual(signature.environment, {FOO: 'bar'});
    assert.deepEqual(signature.exports, ["export TEST_FLAG='value with spaces'"]);
    assert.equal(signature.needGpu, false);
    assert.match(signature.digest, /^[0-9a-f]{64}$/u);
});

void test('runtime signatures expose GPU requirements for CPU-only rejection', () => {
    const signature = runtimeSignature(fixture({
        docker_specs: {run_args: {cuda_visible_num: 1}},
    }));
    assert.equal(signature.needGpu, true);
});

void test('selection combines filters before offset and limit', () => {
    const instances = [
        {...fixture(), instance_id: 'a', repo: 'one/repo'},
        {...fixture(), instance_id: 'b', repo: 'one/repo'},
        {...fixture(), instance_id: 'c', repo: 'two/repo'},
    ];
    assert.deepEqual(selectInstances(instances, {
        taskIds: [], repos: ['one/repo'], levels: [1], offset: 1, limit: 1,
    }).map(({instance_id}) => instance_id), ['b']);
});

void test('byte sizes and image names are bounded and deterministic', () => {
    assert.equal(parseByteSize(undefined), 64 * 1024 ** 2);
    assert.equal(parseByteSize('512MiB'), 512 * 1024 ** 2);
    assert.equal(normalizeImageName('GHCR.IO/Org/Image:Tag'), 'ghcr.io/org/image:tag');
    assert.throws(() => parseByteSize('1mb'), /outside Sprout policy bounds/u);
});

void test('dataset levels are derived from v1.1 instance IDs when the column is absent', () => {
    const parsed = FeatureBenchInstanceSchema.parse({
        ...fixture(),
        instance_id: 'owner__repo.case.lv2',
        level: undefined,
    });
    assert.equal(parsed.level, 2);
});

function fixture(repoSettings?: Record<string, unknown>): FeatureBenchInstance {
    return {
        instance_id: 'owner__repo-1-lv1',
        problem_statement: 'Implement the feature.',
        image_name: 'featurebench/example:latest',
        level: 1,
        repo: 'owner/repo',
        FAIL_TO_PASS: [],
        PASS_TO_PASS: [],
        repo_settings: repoSettings,
    };
}

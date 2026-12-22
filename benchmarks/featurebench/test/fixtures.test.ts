import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fixtureMetadataMatches} from '../src/fixtures';

void test('fixture cache identity includes the resolved Docker image', () => {
    const metadata = {
        instanceId: 'task-1',
        datasetSha: 'dataset-sha',
        imageName: 'docker.io/example/task',
        imageId: 'sha256:image-one',
    };

    assert.equal(fixtureMetadataMatches(
        metadata, 'task-1', 'dataset-sha', 'docker.io/example/task', 'sha256:image-one',
    ), true);
    assert.equal(fixtureMetadataMatches(
        metadata, 'task-1', 'dataset-sha', 'docker.io/example/task', 'sha256:image-two',
    ), false);
});

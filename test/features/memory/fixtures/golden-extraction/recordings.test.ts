import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    parseCuratorWireOutput,
} from '../../../../../src/features/memory/formation/memory-formation-candidates';
import {loadAllGoldenCases} from './golden-case.schema';
import {
    currentGoldenRecordingMetadata,
    goldenCandidateContract,
    goldenFormationWireContract,
} from './golden-definitions';
import {
    loadGoldenRecordings,
    recordedRatio,
    recordingSkipReason,
} from './recordings';

/**
 * The skip path and the coverage ratio decide whether the offline suite is
 * measuring anything, so they are covered here rather than only exercised by
 * whichever case happens to be missing a recording.
 */

const PROVIDER = 'openai';
const MODEL = 'gpt-5-codex';

void test('the committed recordings parse and cover every golden case', () => {
    const recordings = loadGoldenRecordings(PROVIDER, MODEL);
    assert.deepEqual(
        recordings.metadata,
        currentGoldenRecordingMetadata({
            origin: 'hand_authored',
            provider: PROVIDER,
            model: MODEL,
        }),
    );
    const cases = loadAllGoldenCases();
    const missing = cases
        .filter((entry) => !recordings.byCaseId.has(entry.id))
        .map((entry) => entry.id);
    assert.deepEqual(missing, []);
    const stray = [...recordings.byCaseId.keys()]
        .filter((id) => !cases.some((entry) => entry.id === id));
    assert.deepEqual(stray, [], 'a recording refers to a case that no longer exists');
});

void test('every recording decodes through the real wire and canonical contracts', () => {
    const recordings = loadGoldenRecordings(PROVIDER, MODEL);
    for (const recording of recordings.byCaseId.values()) {
        const decoded = goldenFormationWireContract().parse(
            parseCuratorWireOutput(recording.output),
        );
        assert.doesNotThrow(
            () => goldenCandidateContract().parse(decoded),
            `${recording.caseId} did not satisfy the canonical candidate contract`,
        );
    }
});

void test('an unknown provider or model loads as an empty set rather than throwing', () => {
    const recordings = loadGoldenRecordings('nowhere', 'nothing');
    assert.equal(recordings.metadata, null);
    assert.equal(recordings.byCaseId.size, 0);
    assert.equal(recordedRatio(['a', 'b'], recordings), 0);
});

void test('a missing recording produces a named, actionable skip reason', () => {
    const recordings = loadGoldenRecordings(PROVIDER, MODEL);
    assert.equal(recordingSkipReason('preferences-01', recordings), null);
    const reason = recordingSkipReason('preferences-999', recordings);
    assert.ok(reason);
    assert.match(reason, /preferences-999/u);
    assert.match(reason, /openai\/gpt-5-codex/u);
    assert.match(reason, /SPROUT_MEMORY_GOLDEN_LIVE=1/u);
});

void test('the recorded ratio is the fraction of cases with a recording', () => {
    const recordings = loadGoldenRecordings(PROVIDER, MODEL);
    assert.equal(recordedRatio([], recordings), 1);
    assert.equal(
        recordedRatio(['preferences-01', 'preferences-02', 'preferences-999'], recordings),
        2 / 3,
    );
});

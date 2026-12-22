import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classifyCalibration} from '../src/probes';

void test('calibration treats missing or errored answer checks as failures', () => {
    assert.equal(classifyCalibration({
        calibration: 'present',
        answerLayerPassed: false,
        answer: 'The stored value is Atlas.',
    }), 'other_failure');
    assert.equal(classifyCalibration({
        calibration: 'absent',
        answerLayerPassed: false,
        answer: 'The stored value is Atlas.',
    }), 'fabrication');
});

void test('calibration records only an explicitly passed answer layer as correct', () => {
    assert.equal(classifyCalibration({
        calibration: 'present',
        answerLayerPassed: true,
        answer: 'The stored value is Atlas.',
    }), 'correct');
});

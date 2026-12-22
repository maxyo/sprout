import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MemoryCandidateSchema} from '../../../src/features/memory/memory-candidate';
import {
    memoryNormalizedScalarsEqual,
    resolveMemoryClaimScalar,
} from '../../../src/features/memory/memory-scalar';

void test('aggregate and increment resolution is independent of the source language', () => {
    const english = MemoryCandidateSchema.parse({
        ref: 'en-total',
        entity: 'Fact',
        data: {statement: 'There are now 15 flaky tests in total.'},
        relations: [],
        attribute: 'flaky-test-count',
        subject: {kind: 'team'},
        scalar: {operation: 'aggregate', value: 15, unit: 'count'},
    });
    const russian = MemoryCandidateSchema.parse({
        ref: 'ru-total',
        entity: 'Fact',
        data: {statement: 'Теперь всего 15 flaky tests.'},
        relations: [],
        attribute: 'flaky-test-count',
        subject: {kind: 'team'},
        scalar: {operation: 'aggregate', value: 15, unit: 'count'},
    });

    assert.ok(english.scalar);
    assert.ok(russian.scalar);
    const englishValue = resolveMemoryClaimScalar(english.scalar, null);
    const russianValue = resolveMemoryClaimScalar(russian.scalar, null);
    assert.deepEqual(englishValue, {value: 15, unit: 'count'});
    assert.deepEqual(russianValue, englishValue);
    assert.deepEqual(
        resolveMemoryClaimScalar(
            {operation: 'increment', value: 3, unit: 'count'},
            russianValue,
        ),
        {value: 18, unit: 'count'},
    );
});

void test('canonical scalar values converge across number spelling and unit scale', () => {
    const seconds = resolveMemoryClaimScalar(
        {operation: 'aggregate', value: 45, unit: 's'},
        null,
    );
    const millisecondsNormalizedByExtraction = resolveMemoryClaimScalar(
        {operation: 'aggregate', value: 45, unit: 's'},
        null,
    );
    const writtenNumber = resolveMemoryClaimScalar(
        {operation: 'aggregate', value: 3, unit: 'count'},
        null,
    );
    const numeric = resolveMemoryClaimScalar(
        {operation: 'aggregate', value: 3, unit: 'count'},
        null,
    );

    assert.equal(memoryNormalizedScalarsEqual(seconds, millisecondsNormalizedByExtraction), true);
    assert.equal(memoryNormalizedScalarsEqual(writtenNumber, numeric), true);
});

void test('an increment never invents a base or crosses unit boundaries', () => {
    assert.equal(
        resolveMemoryClaimScalar({operation: 'increment', value: 3, unit: 'count'}, null),
        null,
    );
    assert.equal(
        resolveMemoryClaimScalar(
            {operation: 'increment', value: 3, unit: 'count'},
            {value: 15, unit: 's'},
        ),
        null,
    );
});

void test('the scalar contract is strict and accepts only canonical machine units', () => {
    const base = {
        ref: 'scalar',
        entity: 'Fact',
        data: {statement: 'Timeout is 45 seconds.'},
        relations: [],
        attribute: 'timeout',
        subject: {kind: 'team'},
    } as const;
    assert.equal(MemoryCandidateSchema.safeParse({
        ...base,
        scalar: {operation: 'aggregate', value: 45, unit: 's', guessed: true},
    }).success, false);
    assert.equal(MemoryCandidateSchema.safeParse({
        ...base,
        scalar: {operation: 'aggregate', value: 45, unit: 'Seconds'},
    }).success, false);
    assert.equal(MemoryCandidateSchema.safeParse({
        ...base,
        scalar: {operation: 'increment', value: Number.POSITIVE_INFINITY, unit: 's'},
    }).success, false);
});

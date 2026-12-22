import assert from 'node:assert/strict';
import test from 'node:test';
import {createAuditErrorMetadata} from '../../src/platform/persistence/audit-error-metadata';
import {WorkflowEngineLaunchError} from '../../src/features/workflows/engine/workflow-engine-launch.service';

void test('audit error metadata preserves a redacted bounded typed cause chain', () => {
    const nested = new Error(
        'SQLITE_ERROR: no such column: workflowDisplayName token=secret-value',
    );
    nested.name = 'SqliteError';
    const error = new WorkflowEngineLaunchError(
        'persistence_failed',
        'Workflow could not be queued.',
        nested,
    );
    const errorAt = new Date('2026-08-11T00:00:00.000Z');

    const metadata = createAuditErrorMetadata(error, {at: errorAt});

    assert.equal(metadata.errorCode, 'persistence_failed');
    assert.equal(metadata.errorAt, errorAt);
    assert.match(metadata.errorMessage, /Workflow could not be queued/u);
    assert.match(metadata.errorMessage, /no such column: workflowDisplayName/u);
    assert.doesNotMatch(metadata.errorMessage, /secret-value/u);
    assert.match(metadata.errorMessage, /token=\[REDACTED\]/u);
    assert.ok(metadata.errorMessage.length <= 2_048);
});

void test('audit error metadata bounds hostile codes and diagnostics', () => {
    const metadata = createAuditErrorMetadata(
        Object.assign(new Error(`failure ${'x'.repeat(4_000)}`), {
            code: `bad code ${'y'.repeat(500)}`,
        }),
    );

    assert.match(metadata.errorCode, /^bad_code_/u);
    assert.equal(metadata.errorCode.length, 128);
    assert.equal(metadata.errorMessage.length, 2_048);
});

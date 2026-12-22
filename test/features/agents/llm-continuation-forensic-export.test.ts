import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {
    LlmContinuationRecord,
    LlmContinuationRepository,
} from '../../../src/platform/persistence/repositories/llm-continuation.repository';
import {
    LlmContinuationIntegrityError,
    LlmContinuationStore,
} from '../../../src/features/agents/llm/sessions/llm-continuation.store';

void test('LlmContinuationStore forensic chain reads expired ancestors without availability checks', async () => {
    const parent = continuationFixture({
        id: 'continuation-parent',
        parentId: null,
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
        plaintext: 'parent plaintext',
    });
    const child = continuationFixture({
        id: 'continuation-child',
        parentId: parent.row.id,
        createdAt: new Date('2020-01-02T00:00:00.000Z'),
        plaintext: 'child plaintext',
    });
    const rows = new Map([
        [parent.row.id, parent.row],
        [child.row.id, child.row],
    ]);
    const reads: string[] = [];
    const store = new LlmContinuationStore(
        {
            async findById(id: string) {
                reads.push(id);
                return rows.get(id) ?? null;
            },
            async isRevoked() {
                assert.fail('Forensic reads must bypass revocation availability checks.');
            },
        } as unknown as LlmContinuationRepository,
        {} as AppConfig,
    );

    const result = await store.readForensicChain([child.row.id]);

    assert.deepEqual(reads, ['continuation-child', 'continuation-parent']);
    assert.deepEqual(result.missingIds, []);
    assert.deepEqual(result.records.map((record) => record.id), [
        'continuation-parent',
        'continuation-child',
    ]);
    const parentRecord = result.records[0];
    assert.ok(parentRecord);
    assert.equal('stateJson' in parentRecord, false);
    assert.equal(
        parentRecord.state.state.kind === 'openai_responses_input'
            ? parentRecord.state.state.input[0]?.content
            : null,
        'parent plaintext',
    );
});

void test('LlmContinuationStore forensic chain fails closed on unreadable JSON', async () => {
    const fixture = continuationFixture({
        id: 'continuation-corrupt',
        parentId: null,
        createdAt: new Date('2020-01-01T00:00:00.000Z'),
        plaintext: 'unreachable',
    });
    fixture.row.stateJson = '{';
    const store = new LlmContinuationStore(
        {
            async findById() {
                return fixture.row;
            },
        } as unknown as LlmContinuationRepository,
        {} as AppConfig,
    );

    await assert.rejects(
        store.readForensicChain([fixture.row.id]),
        LlmContinuationIntegrityError,
    );
});

function continuationFixture(input: {
    id: string;
    parentId: string | null;
    createdAt: Date;
    plaintext: string;
}): {row: LlmContinuationRecord; envelopeJson: string} {
    const expiresAt = new Date('2020-02-01T00:00:00.000Z');
    const state = {
        kind: 'openai_responses_input' as const,
        input: [{role: 'assistant', content: input.plaintext}],
        remoteId: null,
    };
    const stateDigest = sha256(JSON.stringify(state));
    const access = {
        provider: 'codex' as const,
        model: 'gpt-test',
        runtimeMode: 'api' as const,
        principalUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        teamId: 'team-1',
        credentialSource: 'personal' as const,
        credentialFingerprint: `sha256:${'1'.repeat(64)}`,
        bindingDigest: null,
        compatibilityDigest: `sha256:${'2'.repeat(64)}`,
    };
    const row: LlmContinuationRecord = {
        id: input.id,
        parentId: input.parentId,
        usage: 'interactive',
        provider: access.provider,
        model: access.model,
        runtimeMode: access.runtimeMode,
        principalUserId: access.principalUserId,
        credentialOwnerUserId: access.credentialOwnerUserId,
        teamId: access.teamId,
        credentialFingerprint: access.credentialFingerprint,
        bindingDigest: access.bindingDigest,
        compatibilityDigest: access.compatibilityDigest,
        agentName: 'assistant',
        scopeId: 'slack:C1:T1',
        credentialSource: access.credentialSource,
        stateKind: state.kind,
        stateJson: '',
        stateDigest,
        createdAt: input.createdAt,
        expiresAt,
    };
    row.stateJson = JSON.stringify({
            version: 1,
            id: row.id,
            parentId: row.parentId,
            usage: row.usage,
            access,
            agentName: row.agentName,
            scopeId: row.scopeId,
            stateKind: row.stateKind,
            stateDigest: row.stateDigest,
            createdAt: row.createdAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
            state,
        });
    return {
        row,
        envelopeJson: row.stateJson,
    };
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

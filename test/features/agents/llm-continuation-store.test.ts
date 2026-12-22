import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Column, DataSource, Entity, PrimaryColumn} from 'typeorm';
import {
    buildContinuationAccess,
    buildRuntimeContinuationAccess,
} from '../../../src/features/agents/llm/continuations/continuation-access';
import {
    LlmContinuationBindingMismatchError,
    LlmContinuationIntegrityError,
    LlmContinuationRevokedError,
    LlmContinuationStore,
} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import {LlmContinuationCleanupService} from '../../../src/features/agents/llm/sessions/llm-continuation-cleanup.service';
import type {LlmRawTraceEventService} from '../../../src/features/agents/llm/raw-trace';
import type {AgentConversationSessionService} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import {AgentConversationBindingEntity} from '../../../src/features/agents/llm/sessions/agent-conversation-binding.entity';
import type {
    LlmContinuationAccess,
    LlmContinuationSnapshot,
} from '../../../src/features/agents/llm/sessions/llm-continuation.types';
import {
    LlmContinuationEntity,
    LlmContinuationRevocationEntity,
} from '../../../src/platform/persistence/entities/llm-continuation.entity';
import {LlmContinuationRepository} from '../../../src/platform/persistence/repositories/llm-continuation.repository';
import {createAppConfig} from '../../helpers/config.helper';

const BINDING_DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

@Entity({name: 'workflow_session_checkpoints'})
class WorkflowCheckpointReferenceEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    continuationId!: string;
}

void test('forkApiContinuation clones public OpenAI state without mutating the source', async () => {
    await withStore(async ({repository, store}) => {
        const source = await createInteractiveOpenAi(store, {
            input: [],
            remoteId: 'resp-parent',
        });

        const seed = await forkSeed(store, source);

        assert.notEqual(seed.id, source.id);
        assert.equal(seed.parentId, source.id);
        assert.equal(seed.usage, 'formation_seed');
        assert.equal(seed.stateDigest, source.stateDigest);
        assert.deepEqual(seed.state, {kind: 'openai_responses_input', input: [], remoteId: 'resp-parent'});
        assert.equal(seed.access.bindingDigest, BINDING_DIGEST);
        assert.equal(seed.access.provider, source.access.provider);
        assert.equal(seed.access.principalUserId, source.access.principalUserId);

        const reloadedSource = await store.inspectContinuation(source.id);
        assert.equal(reloadedSource.parentId, null);
        assert.equal(reloadedSource.usage, 'interactive');
        assert.equal(reloadedSource.access.bindingDigest, null);
        assert.equal((reloadedSource.state as typeof source.state).remoteId, 'resp-parent');
        assert.equal(await repository.findById(seed.id) !== null, true);
    });
});

void test('forkApiContinuation deep-copies bounded OpenAI and Anthropic histories', async () => {
    await withStore(async ({store}) => {
        const chatSource = await createInteractiveOpenAi(store, {
            input: Array.from({length: 55}, (_, index) => ({role: 'user', content: `chat-${index}`})),
            remoteId: null,
        });
        const chatSeed = await forkSeed(store, chatSource, 'chat-seed');
        assert.equal(chatSeed.state.kind, 'openai_responses_input');
        assert.equal(chatSeed.state.input.length, 50);
        assert.deepEqual(chatSeed.state.input[0], {role: 'user', content: 'chat-5'});
        chatSeed.state.input[0] = {role: 'user', content: 'mutated'};
        const storedChatSeed = await store.inspectContinuation(chatSeed.id);
        const storedChatSource = await store.inspectContinuation(chatSource.id);
        assert.deepEqual(storedChatSeed.state.kind === 'openai_responses_input'
            ? storedChatSeed.state.input[0]
            : null, {role: 'user', content: 'chat-5'});
        assert.deepEqual(storedChatSource.state.kind === 'openai_responses_input'
            ? storedChatSource.state.input[0]
            : null, {role: 'user', content: 'chat-5'});

        const anthropicAccess = apiAccess('claude', 'interactive', null);
        const anthropicSource = await store.create({
            id: 'anthropic-source',
            parentId: null,
            usage: 'interactive',
            access: anthropicAccess,
            agentName: 'assistant',
            scopeId: 'telegram:dm:user',
            state: {
                kind: 'anthropic_messages',
                messages: Array.from({length: 55}, (_, index) => ({
                    role: index % 2 === 0 ? 'user' : 'assistant',
                    content: `anthropic-${index}`,
                })),
            },
        });
        const anthropicSeed = await forkSeed(store, anthropicSource, 'anthropic-seed');
        assert.equal(anthropicSeed.state.kind, 'anthropic_messages');
        assert.equal(anthropicSeed.state.messages.length, 50);
        assert.deepEqual(anthropicSeed.state.messages[0], {
            role: 'assistant',
            content: 'anthropic-5',
        });
    });
});

void test('API continuation state compaction preserves the newest items within the byte limit', async () => {
    await withStore(async ({store}) => {
        const source = await createInteractiveOpenAi(store, {
            input: Array.from({length: 5}, (_, index) => ({
                role: 'user',
                content: `${index}:${'x'.repeat(2 * 1024 * 1024)}`,
            })),
            remoteId: null,
        });

        assert.equal(source.state.input.length, 3);
        assert.match(String(source.state.input[0]?.content), /^2:/u);
        assert.match(String(source.state.input[2]?.content), /^4:/u);
    });
});

void test('forkApiContinuation enforces exact digest, source binding, API state, and source TTL', async () => {
    await withStore(async ({store}) => {
        const source = await createInteractiveOpenAi(store, {input: [], remoteId: 'resp-parent'});
        await assert.rejects(
            forkSeed(store, {...source, stateDigest: OTHER_DIGEST}),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );

        const boundSource = await store.create({
            id: 'bound-interactive-source',
            parentId: null,
            usage: 'interactive',
            access: apiAccess('codex', 'interactive', OTHER_DIGEST),
            agentName: 'assistant',
            scopeId: 'slack:dm:user',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'resp-bound'},
        });
        await assert.rejects(
            store.forkApiContinuation({
                source: {
                    id: boundSource.id,
                    stateDigest: boundSource.stateDigest,
                    usage: 'interactive',
                    bindingDigest: null,
                },
                target: {
                    usage: 'formation_seed',
                    agentName: 'memory-curator',
                    scopeId: 'formation:bound-source',
                    bindingDigest: BINDING_DIGEST,
                    expiresAt: inOneHour(),
                },
            }),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );

        const cliSource = await store.create({
            id: 'cli-source',
            parentId: null,
            usage: 'interactive',
            access: cliAccess(),
            agentName: 'assistant',
            scopeId: 'slack:dm:user',
            state: {
                kind: 'executor_state',
                nativeSessionId: 'native-cli',
                files: [{path: 'rollout.jsonl', contentBase64: 'e30='}],
            },
        });
        await assert.rejects(
            forkSeed(store, cliSource),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );

        const clamped = await store.forkApiContinuation({
            source: sourceRef(source),
            target: {
                usage: 'formation_seed',
                agentName: 'memory-curator',
                scopeId: 'formation:clamped',
                bindingDigest: BINDING_DIGEST,
                expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
            },
        });
        assert.equal(clamped.expiresAt.toISOString(), source.expiresAt.toISOString());
    });
});

void test('only formation_seed to formation_attempt may cross continuation usage', async () => {
    await withStore(async ({store}) => {
        const source = await createInteractiveOpenAi(store, {input: [], remoteId: 'resp-parent'});
        const seed = await forkSeed(store, source);

        const restoredSeed = await store.load({
            id: seed.id,
            usage: 'formation_attempt',
            access: seed.access,
            stateKind: 'openai_responses_input',
        });
        assert.equal(restoredSeed?.id, seed.id);

        const attempt = await store.create({
            id: 'formation-attempt',
            parentId: seed.id,
            usage: 'formation_attempt',
            access: seed.access,
            agentName: 'memory-curator',
            scopeId: 'formation:job:attempt',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'resp-attempt'},
        });
        assert.equal(attempt.parentId, seed.id);
        assert.equal(attempt.usage, 'formation_attempt');

        await assert.rejects(
            store.create({
                id: 'invalid-interactive-to-attempt',
                parentId: source.id,
                usage: 'formation_attempt',
                access: seed.access,
                agentName: 'memory-curator',
                scopeId: 'formation:invalid',
                state: {kind: 'openai_responses_input', input: [], remoteId: 'resp-invalid'},
            }),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );
        await assert.rejects(
            store.create({
                id: 'invalid-seed-to-interactive',
                parentId: seed.id,
                usage: 'interactive',
                access: seed.access,
                agentName: 'assistant',
                scopeId: 'slack:dm:user',
                state: {kind: 'openai_responses_input', input: [], remoteId: 'resp-invalid'},
            }),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );
    });
});

void test('findLatest defaults to interactive and cannot select a newer formation seed', async () => {
    await withStore(async ({repository, store}) => {
        const source = await createInteractiveOpenAi(store, {input: [], remoteId: 'resp-parent'});
        await store.forkApiContinuation({
            source: sourceRef(source),
            target: {
                usage: 'formation_seed',
                agentName: source.agentName,
                scopeId: source.scopeId ?? 'slack:dm:user',
                bindingDigest: BINDING_DIGEST,
                expiresAt: inOneHour(),
            },
        });

        const latest = await repository.findLatest({
            agentName: source.agentName,
            scopeId: source.scopeId,
            usage: 'interactive',
            access: source.access,
        });
        assert.equal(latest?.id, source.id);
        assert.equal(latest?.usage, 'interactive');
    });
});

void test('findLatest skips newer interactive continuations with incompatible access', async () => {
    await withStore(async ({dataSource, repository, store}) => {
        const compatibleAccess = apiAccess('codex', 'interactive', null);
        const commonAccess = {
            provider: 'codex' as const,
            continuationBinding: {usage: 'interactive' as const, bindingDigest: null},
            principalUserId: compatibleAccess.principalUserId,
            credentialOwnerUserId: compatibleAccess.credentialOwnerUserId,
            teamId: compatibleAccess.teamId,
            credentialSource: compatibleAccess.credentialSource,
        };
        const incompatibleAccesses: readonly LlmContinuationAccess[] = [
            buildContinuationAccess({
                ...commonAccess,
                model: 'gpt-next',
                runtimeMode: 'api',
                backend: 'openai-public',
                stateFormat: 'openai_responses_input.v1',
            }),
            buildContinuationAccess({
                ...commonAccess,
                model: compatibleAccess.model,
                runtimeMode: 'cli',
                backend: 'codex-cli-app-server',
                stateFormat: 'executor-state-v2',
            }),
            buildContinuationAccess({
                ...commonAccess,
                credentialOwnerUserId: 'different-owner',
                model: compatibleAccess.model,
                runtimeMode: 'api',
                backend: 'openai-public',
                stateFormat: 'openai_responses_input.v1',
            }),
            buildContinuationAccess({
                ...commonAccess,
                model: compatibleAccess.model,
                runtimeMode: 'api',
                backend: 'different-backend',
                stateFormat: 'openai_responses_input.v1',
            }),
            buildContinuationAccess({
                ...commonAccess,
                continuationBinding: {
                    usage: 'interactive',
                    bindingDigest: OTHER_DIGEST,
                },
                model: compatibleAccess.model,
                runtimeMode: 'api',
                backend: 'openai-public',
                stateFormat: 'openai_responses_input.v1',
            }),
        ];
        const continuationRows = dataSource.getRepository(LlmContinuationEntity);

        for (const [index, incompatibleAccess] of incompatibleAccesses.entries()) {
            const scopeId = `slack:compatibility:${index}`;
            const compatibleId = `compatible-${index}`;
            const incompatibleId = `incompatible-${index}`;
            await createInteractiveForAccess(
                store,
                compatibleId,
                scopeId,
                compatibleAccess,
            );
            await createInteractiveForAccess(
                store,
                incompatibleId,
                scopeId,
                incompatibleAccess,
            );
            await continuationRows.update(
                {id: compatibleId},
                {createdAt: new Date('2026-08-10T00:00:00.000Z')},
            );
            await continuationRows.update(
                {id: incompatibleId},
                {createdAt: new Date('2026-08-10T00:01:00.000Z')},
            );

            const latest = await repository.findLatest({
                agentName: 'assistant',
                scopeId,
                usage: 'interactive',
                access: compatibleAccess,
                now: new Date('2026-08-10T00:02:00.000Z'),
            });
            assert.equal(latest?.id, compatibleId);
        }

        const incompatibleOnlyScope = 'slack:compatibility:none';
        await createInteractiveForAccess(
            store,
            'incompatible-only',
            incompatibleOnlyScope,
            incompatibleAccesses[0]!,
        );
        const missing = await repository.findLatest({
            agentName: 'assistant',
            scopeId: incompatibleOnlyScope,
            usage: 'interactive',
            access: compatibleAccess,
            now: new Date('2026-08-10T00:02:00.000Z'),
        });
        assert.equal(missing, null);
    });
});

void test('findLatest does not select a head from the previous prompt input compatibility format', async () => {
    await withStore(async ({repository, store}) => {
        const currentAccess = buildRuntimeContinuationAccess({
            provider: 'codex',
            model: 'gpt-test',
            mode: 'direct',
            continuationBinding: {usage: 'interactive', bindingDigest: null},
            principalUserId: 'principal-user',
            credentialOwnerUserId: 'credential-owner',
            teamId: 'team',
            credentialSource: 'personal',
        });
        const legacyAccess: LlmContinuationAccess = {
            ...currentAccess,
            compatibilityDigest: legacyCompatibilityDigest([
                'codex',
                'gpt-test',
                'api',
                'openai-public',
                'openai_responses_input.v1',
            ]),
        };
        const scopeId = 'slack:legacy-prompt-head';
        await createInteractiveForAccess(store, 'legacy-prompt-head', scopeId, legacyAccess);

        const latest = await repository.findLatest({
            agentName: 'assistant',
            scopeId,
            usage: 'interactive',
            access: currentAccess,
        });

        assert.equal(latest, null);
    });
});

void test('forkApiContinuation participates in the caller EntityManager transaction', async () => {
    await withStore(async ({dataSource, store}) => {
        const source = await createInteractiveOpenAi(store, {input: [], remoteId: 'resp-parent'});
        const rollback = new Error('rollback formation enqueue');
        await assert.rejects(
            dataSource.transaction(async (manager) => {
                await store.forkApiContinuation({
                    source: sourceRef(source),
                    target: {
                        usage: 'formation_seed',
                        agentName: 'memory-curator',
                        scopeId: 'formation:rollback',
                        bindingDigest: BINDING_DIGEST,
                        expiresAt: inOneHour(),
                    },
                }, {manager});
                throw rollback;
            }),
            (error: unknown) => error === rollback,
        );
        assert.equal(await dataSource.getRepository(LlmContinuationEntity).countBy({
            usage: 'formation_seed',
        }), 0);
        assert.equal(await dataSource.getRepository(LlmContinuationEntity).countBy({
            usage: 'interactive',
        }), 1);
    });
});

void test('formation cleanup deletes expired leaves before their expired parent', async () => {
    await withStore(async ({dataSource, repository, store}) => {
        const source = await createInteractiveOpenAi(store, {input: [], remoteId: 'resp-parent'});
        const seedWithAttempt = await forkSeed(store, source, 'seed-with-attempt');
        const orphanSeed = await forkSeed(store, source, 'orphan-seed');
        const attempt = await store.create({
            id: 'expired-attempt',
            parentId: seedWithAttempt.id,
            usage: 'formation_attempt',
            access: seedWithAttempt.access,
            agentName: 'memory-curator',
            scopeId: 'formation:attempt',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'resp-attempt'},
        });
        const raw = dataSource.getRepository(LlmContinuationEntity);
        const expiredAt = new Date(Date.now() - 1_000);
        await raw.update([seedWithAttempt.id, orphanSeed.id, attempt.id], {expiresAt: expiredAt});

        assert.equal(await store.cleanupExpiredFormationContinuations({
            now: new Date(),
            limit: 10,
        }), 2);
        assert.equal(await repository.findById(orphanSeed.id), null);
        assert.equal(await repository.findById(attempt.id), null);
        assert.notEqual(await repository.findById(seedWithAttempt.id), null);
        assert.notEqual(await repository.findById(source.id), null);

        assert.equal(await store.cleanupExpiredFormationContinuations({
            now: new Date(),
            limit: 10,
        }), 1);
        assert.equal(await repository.findById(seedWithAttempt.id), null);
        assert.notEqual(await repository.findById(source.id), null);

        assert.equal(await store.cleanupExpiredFormationContinuations({
            now: new Date(),
            limit: 10,
        }), 0);
        assert.notEqual(await repository.findById(source.id), null);
    });
});

void test('persisted JSON carries a versioned self-checking envelope', async () => {
    await withStore(async ({repository, store}) => {
        const source = await createInteractiveOpenAi(store, {
            input: [{role: 'user', content: 'secret prompt'}],
            remoteId: 'provider-response-secret',
        });
        const row = await repository.findById(source.id);
        assert.ok(row);
        assert.equal(row.stateJson.includes('secret prompt'), true);
        assert.equal(row.stateJson.includes('provider-response-secret'), true);
        const envelope = JSON.parse(row.stateJson) as Record<string, unknown>;
        assert.equal(envelope.version, 1);
        assert.equal(envelope.id, source.id);
        assert.equal(envelope.parentId, null);
        assert.equal(envelope.usage, 'interactive');
        assert.deepEqual(envelope.access, source.access);
        assert.equal(envelope.agentName, source.agentName);
        assert.equal(envelope.scopeId, source.scopeId);
        assert.equal(envelope.stateKind, source.state.kind);
        assert.equal(envelope.stateDigest, source.stateDigest);
        assert.equal(envelope.createdAt, source.createdAt.toISOString());
        assert.equal(envelope.expiresAt, source.expiresAt.toISOString());
        assert.deepEqual(envelope.state, source.state);

        await repository.insert({...row, id: 'copied-ciphertext'});
        await assert.rejects(
            store.load({
                id: 'copied-ciphertext',
                usage: 'interactive',
                access: source.access,
                stateKind: 'openai_responses_input',
            }),
            (error: unknown) => error instanceof LlmContinuationIntegrityError
                && !error.message.includes('copied-ciphertext'),
        );
    });
});

void test('revocation wins over expiry while only missing or expired sources are unavailable', async () => {
    await withStore(async ({dataSource, repository, store}) => {
        const revoked = await createInteractiveOpenAi(store, {input: [], remoteId: 'revoked'});
        const expired = await store.create({
            id: 'expired-only',
            parentId: null,
            usage: 'interactive',
            access: revoked.access,
            agentName: 'assistant',
            scopeId: 'slack:dm:user',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'expired'},
        });
        const past = new Date(Date.now() - 1_000);
        await dataSource.getRepository(LlmContinuationEntity).update(
            [revoked.id, expired.id],
            {expiresAt: past},
        );
        await repository.revoke(revoked.id);

        await assert.rejects(
            store.load({
                id: revoked.id,
                usage: 'interactive',
                access: revoked.access,
                stateKind: 'openai_responses_input',
            }),
            (error: unknown) => error instanceof LlmContinuationRevokedError,
        );
        assert.equal(await store.load({
            id: expired.id,
            usage: 'interactive',
            access: expired.access,
            stateKind: 'openai_responses_input',
        }), null);
        assert.equal(await store.load({
            id: 'missing-continuation',
            usage: 'interactive',
            access: expired.access,
            stateKind: 'openai_responses_input',
        }), null);
    });
});

void test('workflow branches may change target provenance but not access binding', async () => {
    await withStore(async ({store}) => {
        const access = apiAccess('codex', 'workflow', BINDING_DIGEST);
        const source = await store.create({
            id: 'workflow-scout',
            parentId: null,
            usage: 'workflow',
            access,
            agentName: 'scout',
            scopeId: 'workflow:run:scout',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'scout-response'},
        });
        const child = await store.create({
            id: 'workflow-probe',
            parentId: source.id,
            usage: 'workflow',
            access,
            agentName: 'implementation-probe',
            scopeId: 'workflow:run:probe',
            state: {kind: 'openai_responses_input', input: [], remoteId: 'probe-response'},
        });
        assert.equal(child.parentId, source.id);
        assert.equal(child.agentName, 'implementation-probe');
        assert.equal(child.scopeId, 'workflow:run:probe');

        await assert.rejects(
            store.create({
                id: 'workflow-wrong-binding',
                parentId: source.id,
                usage: 'workflow',
                access: apiAccess('codex', 'workflow', OTHER_DIGEST),
                agentName: 'implementation-probe',
                scopeId: 'workflow:run:probe-2',
                state: {kind: 'openai_responses_input', input: [], remoteId: null},
            }),
            (error: unknown) => error instanceof LlmContinuationBindingMismatchError,
        );
    });
});

void test('scope revocation is atomic, principal-bound, and wildcard across omitted credential selectors', async () => {
    await withStore(async ({repository, store}) => {
        const shared = {
            credentialOwnerUserId: 'shared-owner',
            credentialSource: 'team' as const,
        };
        const first = await createIdentityContinuation(store, 'caller-1-team-1', {
            principalUserId: 'caller-1', teamId: 'team-1', ...shared,
        });
        const second = await createIdentityContinuation(store, 'caller-1-team-2', {
            principalUserId: 'caller-1', teamId: 'team-2', ...shared,
        });
        const otherPrincipal = await createIdentityContinuation(store, 'caller-2-team-1', {
            principalUserId: 'caller-2', teamId: 'team-1', ...shared,
        });

        await repository.transaction(async (manager) => {
            await repository.revokeScope({
                agentName: 'assistant',
                scopeId: 'shared-conversation',
                usage: 'interactive',
                principalUserId: 'caller-1',
            }, manager);
        });

        assert.equal(await repository.isRevoked(first.id), true);
        assert.equal(await repository.isRevoked(second.id), true);
        assert.equal(await repository.isRevoked(otherPrincipal.id), false);
    });
});

void test('continuation identifiers are bounded before lookup or insertion', async () => {
    await withStore(async ({dataSource, store}) => {
        const access = apiAccess('codex', 'interactive', null);
        const overlongId = 'x'.repeat(257);
        await assert.rejects(store.load({
            id: overlongId,
            usage: 'interactive',
            access,
            stateKind: 'openai_responses_input',
        }));
        await assert.rejects(store.create({
            id: overlongId,
            parentId: null,
            usage: 'interactive',
            access,
            agentName: 'assistant',
            scopeId: 'scope',
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        }));
        await assert.rejects(store.create({
            id: 'bounded-child',
            parentId: overlongId,
            usage: 'interactive',
            access,
            agentName: 'assistant',
            scopeId: 'scope',
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        }));
        assert.equal(await dataSource.getRepository(LlmContinuationEntity).count(), 0);
    });
});

void test('sliding expiry extends only interactive child heads while default lineage remains parent-capped', async () => {
    await withStore(async ({store}) => {
        const parentExpiresAt = new Date(Date.now() + 60 * 60 * 1_000);
        const access = apiAccess('codex', 'interactive', null);
        const parent = await store.create({
            id: 'sliding-parent',
            parentId: null,
            usage: 'interactive',
            access,
            agentName: 'workflow-master',
            scopeId: 'agent-conversation:binding',
            expiresAt: parentExpiresAt,
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        });
        const inherited = await store.create({
            id: 'inherited-child',
            parentId: parent.id,
            usage: 'interactive',
            access,
            agentName: parent.agentName,
            scopeId: parent.scopeId,
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        });
        assert.equal(inherited.expiresAt.toISOString(), parentExpiresAt.toISOString());

        const before = Date.now();
        const sliding = await store.create({
            id: 'sliding-child',
            parentId: parent.id,
            usage: 'interactive',
            access,
            agentName: parent.agentName,
            scopeId: parent.scopeId,
            expiryPolicy: {mode: 'sliding', ttlMs: 2 * 60 * 60 * 1_000},
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        });
        const after = Date.now();
        assert.ok(sliding.expiresAt > parentExpiresAt);
        assert.ok(sliding.expiresAt.getTime() >= before + 2 * 60 * 60 * 1_000);
        assert.ok(sliding.expiresAt.getTime() <= after + 2 * 60 * 60 * 1_000);

        await assert.rejects(store.create({
            id: 'invalid-workflow-sliding-child',
            parentId: null,
            usage: 'workflow',
            access: apiAccess('codex', 'workflow', BINDING_DIGEST),
            agentName: 'workflow-master',
            scopeId: 'workflow:run',
            expiryPolicy: {mode: 'sliding', ttlMs: 2 * 60 * 60 * 1_000},
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        }), /only supported for interactive usage/u);
    });
});

void test('maintenance cleanup peels bounded leaf batches until a short batch', async () => {
    const batchSizes = [100, 100, 10];
    const calls: Array<{now: Date; limit: number}> = [];
    const sessions = {
        async cleanupUnavailable(input: {now: Date; limit: number}) {
            calls.push(input);
            return batchSizes.shift() ?? 0;
        },
    };
    const service = new LlmContinuationCleanupService(
        sessions as unknown as LlmContinuationStore,
        createAppConfig(),
    );
    const now = new Date('2026-08-10T00:00:00.000Z');

    assert.equal(await service.runCleanup(now), 210);
    assert.deepEqual(calls, [
        {now, limit: 100},
        {now, limit: 100},
        {now, limit: 100},
    ]);
});

void test('maintenance cleanup removes expired binding heads before continuation leaves', async () => {
    const calls: string[] = [];
    const bindingBatchSizes = [100, 5];
    const continuationBatchSizes = [100, 1];
    const agentConversations = {
        async cleanupExpired() {
            calls.push('bindings');
            return bindingBatchSizes.shift() ?? 0;
        },
    } as unknown as AgentConversationSessionService;
    const sessions = {
        async cleanupUnavailable() {
            calls.push('continuations');
            return continuationBatchSizes.shift() ?? 0;
        },
    } as unknown as LlmContinuationStore;
    const service = new LlmContinuationCleanupService(
        sessions,
        createAppConfig(),
        agentConversations,
    );

    assert.equal(await service.runCleanup(new Date('2026-08-10T00:00:00.000Z')), 206);
    assert.deepEqual(calls, [
        'bindings',
        'bindings',
        'continuations',
        'continuations',
    ]);
});

void test('maintenance cleanup drains all expired raw trace batches using the history cutoff', async () => {
    const now = new Date('2026-08-10T00:00:00.000Z');
    const config = createAppConfig();
    const calls: Array<{cutoff: Date; limit: number}> = [];
    const batchSizes = [1_000, 1_000, 7];
    const sessions = {
        async cleanupUnavailable() {
            return 0;
        },
    } as unknown as LlmContinuationStore;
    const rawTraceEvents = {
        async purgeBefore(input: {cutoff: Date; limit: number}) {
            calls.push(input);
            return batchSizes.shift() ?? 0;
        },
    } as unknown as LlmRawTraceEventService;
    const service = new LlmContinuationCleanupService(
        sessions,
        config,
        undefined,
        rawTraceEvents,
    );

    assert.equal(await service.runCleanup(now), 2_007);
    assert.deepEqual(calls, [
        {cutoff: new Date(now.getTime() - config.historyCleanupTtlMs), limit: 1_000},
        {cutoff: new Date(now.getTime() - config.historyCleanupTtlMs), limit: 1_000},
        {cutoff: new Date(now.getTime() - config.historyCleanupTtlMs), limit: 1_000},
    ]);
});

void test('continuation cleanup protects a binding head while its expired binding is leased', async () => {
    await withStore(async ({dataSource, store}) => {
        const createdAt = new Date();
        const head = await store.create({
            id: 'leased-binding-head',
            parentId: null,
            usage: 'interactive',
            access: apiAccess('codex', 'interactive', null),
            agentName: 'workflow-master',
            scopeId: 'agent-conversation:binding-1',
            expiresAt: new Date(createdAt.getTime() + 60_000),
            state: {kind: 'openai_responses_input', input: [], remoteId: null},
        });
        const cleanupAt = new Date(head.expiresAt.getTime() + 60_000);
        await dataSource.getRepository(AgentConversationBindingEntity).insert({
            id: 'binding-1',
            callerAgent: 'assistant',
            principalUserId: 'canonical-user',
            teamKey: 'team:core',
            targetAgent: 'workflow-master',
            headContinuationId: head.id,
            revision: 1,
            leaseToken: 'active-lease',
            leaseExpiresAt: new Date(cleanupAt.getTime() + 60_000),
            expiresAt: new Date(cleanupAt.getTime() - 1),
        });

        assert.equal(await store.cleanupUnavailable({now: cleanupAt, limit: 10}), 0);
        await dataSource.getRepository(AgentConversationBindingEntity).delete({id: 'binding-1'});
        assert.equal(await store.cleanupUnavailable({now: cleanupAt, limit: 10}), 1);
    });
});

async function withStore(
    run: (harness: {
        dataSource: DataSource;
        repository: LlmContinuationRepository;
        store: LlmContinuationStore;
    }) => Promise<void>,
): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [
            LlmContinuationEntity,
            LlmContinuationRevocationEntity,
            AgentConversationBindingEntity,
            WorkflowCheckpointReferenceEntity,
        ],
        synchronize: true,
    });
    await dataSource.initialize();
    try {
        const repository = new LlmContinuationRepository(
            dataSource.getRepository(LlmContinuationEntity),
            dataSource.getRepository(LlmContinuationRevocationEntity),
        );
        const config = createAppConfig();
        const store = new LlmContinuationStore(
            repository,
            config,
        );
        await run({dataSource, repository, store});
    } finally {
        await dataSource.destroy();
    }
}

async function createInteractiveForAccess(
    store: LlmContinuationStore,
    id: string,
    scopeId: string,
    access: LlmContinuationAccess,
): Promise<void> {
    if (access.runtimeMode === 'cli') {
        await store.create({
            id,
            parentId: null,
            usage: 'interactive',
            access,
            agentName: 'assistant',
            scopeId,
            state: {
                kind: 'executor_state',
                nativeSessionId: `native-${id}`,
                files: [{path: 'rollout.jsonl', contentBase64: 'e30='}],
            },
        });
        return;
    }
    await store.create({
        id,
        parentId: null,
        usage: 'interactive',
        access,
        agentName: 'assistant',
        scopeId,
        state: {
            kind: 'openai_responses_input',
            input: [],
            remoteId: `response-${id}`,
        },
    });
}

async function createInteractiveOpenAi(
    store: LlmContinuationStore,
    state: {
        input: Record<string, unknown>[];
        remoteId: string | null;
    },
): Promise<LlmContinuationSnapshot<{
    kind: 'openai_responses_input';
    input: Record<string, unknown>[];
    remoteId: string | null;
}>> {
    return store.create({
        id: `openai-source-${state.remoteId ?? 'local'}`,
        parentId: null,
        usage: 'interactive',
        access: apiAccess('codex', 'interactive', null),
        agentName: 'assistant',
        scopeId: 'slack:dm:user',
        state: {kind: 'openai_responses_input', ...state},
    });
}

function apiAccess(
    provider: 'codex' | 'claude',
    usage: 'interactive' | 'workflow' | 'formation_attempt',
    bindingDigest: string | null,
): LlmContinuationAccess {
    return buildContinuationAccess({
        provider,
        model: provider === 'codex' ? 'gpt-test' : 'claude-test',
        runtimeMode: 'api',
        continuationBinding: {usage, bindingDigest},
        principalUserId: 'principal-user',
        credentialOwnerUserId: 'credential-owner',
        teamId: 'team',
        credentialSource: 'personal',
        backend: provider === 'codex' ? 'openai-public' : 'anthropic',
        stateFormat: provider === 'codex'
            ? 'openai_responses_input.v1'
            : 'anthropic_messages.v1',
    });
}

async function createIdentityContinuation(
    store: LlmContinuationStore,
    id: string,
    identity: Readonly<{
        principalUserId: string;
        credentialOwnerUserId: string;
        teamId: string;
        credentialSource: 'personal' | 'team';
    }>,
): Promise<LlmContinuationSnapshot> {
    const access = buildContinuationAccess({
        provider: 'codex',
        model: 'gpt-test',
        runtimeMode: 'api',
        continuationBinding: {usage: 'interactive', bindingDigest: null},
        ...identity,
        backend: 'openai-public',
        stateFormat: 'openai_responses_input.v1',
    });
    return store.create({
        id,
        parentId: null,
        usage: 'interactive',
        access,
        agentName: 'assistant',
        scopeId: 'shared-conversation',
        state: {kind: 'openai_responses_input', input: [], remoteId: null},
    });
}

function cliAccess(): LlmContinuationAccess {
    return buildContinuationAccess({
        provider: 'codex',
        model: 'gpt-test',
        runtimeMode: 'cli',
        continuationBinding: {usage: 'interactive', bindingDigest: null},
        principalUserId: 'principal-user',
        credentialOwnerUserId: 'credential-owner',
        teamId: 'team',
        credentialSource: 'personal',
        backend: 'codex-cli',
        stateFormat: 'executor_state.v1',
    });
}

function sourceRef(snapshot: LlmContinuationSnapshot): {
    id: string;
    stateDigest: string;
    usage: 'interactive';
    bindingDigest: null;
} {
    assert.equal(snapshot.usage, 'interactive');
    assert.equal(snapshot.access.bindingDigest, null);
    return {
        id: snapshot.id,
        stateDigest: snapshot.stateDigest,
        usage: 'interactive',
        bindingDigest: null,
    };
}

function legacyCompatibilityDigest(values: readonly string[]): string {
    const payload = JSON.stringify(['llm_continuation_compatibility', 1, ...values]);
    return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

function forkSeed(
    store: LlmContinuationStore,
    source: LlmContinuationSnapshot,
    scopeId = 'formation:seed',
) {
    return store.forkApiContinuation({
        source: sourceRef(source),
        target: {
            usage: 'formation_seed',
            agentName: 'memory-curator',
            scopeId,
            bindingDigest: BINDING_DIGEST,
            expiresAt: inOneHour(),
        },
    });
}

function inOneHour(): Date {
    return new Date(Date.now() + 60 * 60 * 1_000);
}

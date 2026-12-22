import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CredentialManagerService} from '../../../src/features/identity/auth/credential-manager.service';
import type {LlmCredentialRepository} from '../../../src/features/identity/auth/llm-credential.repository';
import type {LlmProvider, StoredCredential} from '../../../src/features/identity/auth/auth.types';
import type {UserEntity} from '../../../src/features/identity/users/user.entity';
import type {UserService} from '../../../src/features/identity/users/user.service';

type TestUser = Pick<UserEntity, 'userId' | 'teamId' | 'shareLlmApiKey' | 'useTeamLlmQuota'>;

void test('CredentialManagerService resolves an admitted team binding only for an authorized sharer', async () => {
    const {manager, lookups} = createManager({
        credentials: [credential('openai', 'owner-1', 'sk-exact-team-key')],
        users: [
            user({userId: 'owner-1', teamId: 'payments', shareLlmApiKey: true}),
            user({userId: 'requester-1', teamId: 'payments', useTeamLlmQuota: true}),
        ],
    });

    assert.deepEqual(
        await manager.getCredentialForBinding(
            'openai',
            'requester-1',
            {ownerUserId: 'owner-1', source: 'team'},
        ),
        {accessToken: 'sk-exact-team-key', ownerUserId: 'owner-1', source: 'team'},
    );
    assert.deepEqual(lookups, ['openai:owner-1']);
});

void test('CredentialManagerService rejects forged personal and unauthorized team bindings before key lookup', async () => {
    const {manager, lookups} = createManager({
        credentials: [credential('openai', 'owner-1', 'sk-private-key')],
        users: [
            user({userId: 'owner-1', teamId: 'payments', shareLlmApiKey: false}),
            user({userId: 'different-owner', teamId: 'payments', shareLlmApiKey: true}),
            user({userId: 'requester-1', teamId: 'payments', useTeamLlmQuota: true}),
        ],
    });

    assert.equal(await manager.getCredentialForBinding(
        'openai',
        'requester-1',
        {ownerUserId: 'owner-1', source: 'personal'},
    ), null);
    assert.equal(await manager.getCredentialForBinding(
        'openai',
        'requester-1',
        {ownerUserId: 'owner-1', source: 'team'},
    ), null);
    assert.deepEqual(lookups, []);
});

void test('CredentialManagerService resolves a team-shared key for users of the same team', async () => {
    const {manager} = createManager({
        credentials: [credential('openai', 'U-owner', 'sk-owner-key')],
        users: [
            user({userId: 'U-owner', teamId: 'acme', shareLlmApiKey: true}),
            user({userId: 'U-consumer', teamId: 'acme', useTeamLlmQuota: true}),
        ],
    });

    assert.deepEqual(
        await manager.getCredentialForUser('openai', 'U-consumer'),
        {accessToken: 'sk-owner-key', ownerUserId: 'U-owner', source: 'team'},
    );
});

void test('CredentialManagerService requires owner sharing, consumer opt-in and the same team', async () => {
    const {manager} = createManager({
        credentials: [
            credential('anthropic', 'U-owner', 'sk-ant-api03-owner'),
            credential('anthropic', 'U-private', 'sk-ant-api03-private'),
        ],
        users: [
            user({userId: 'U-owner', teamId: 'acme', shareLlmApiKey: true}),
            user({userId: 'U-private', teamId: 'infra', shareLlmApiKey: false}),
            user({userId: 'U-no-team-quota', teamId: 'acme', useTeamLlmQuota: false}),
            user({userId: 'U-other-team', teamId: 'infra', useTeamLlmQuota: true}),
        ],
    });

    assert.equal(await manager.getCredentialForUser('anthropic', 'U-no-team-quota'), null);
    assert.equal(await manager.getCredentialForUser('anthropic', 'U-other-team'), null);
});

void test('CredentialManagerService falls back to the personal key when no teammate has one', async () => {
    const {manager} = createManager({
        credentials: [credential('openai', 'U-consumer', 'sk-personal')],
        users: [
            user({userId: 'U-owner', teamId: 'acme', shareLlmApiKey: true}),
            user({userId: 'U-consumer', teamId: 'acme', useTeamLlmQuota: true}),
        ],
    });

    assert.deepEqual(
        await manager.getCredentialForUser('openai', 'U-consumer'),
        {accessToken: 'sk-personal', ownerUserId: 'U-consumer', source: 'personal'},
    );
    assert.equal(await manager.hasCredential('openai', 'U-consumer'), true);
    assert.equal(await manager.hasCredential('anthropic', 'U-consumer'), false);
});

function createManager(input: {
    credentials: readonly StoredCredential[];
    users: readonly TestUser[];
}): {manager: CredentialManagerService; lookups: string[]} {
    const lookups: string[] = [];
    const repository = {
        async findCredential(provider: LlmProvider, userId: string) {
            lookups.push(`${provider}:${userId}`);
            return input.credentials.find((stored) =>
                stored.provider === provider && stored.ownerUserId === userId) ?? null;
        },
    } as unknown as LlmCredentialRepository;
    const userService = {
        async findByUserId(userId: string) {
            return input.users.find((candidate) => candidate.userId === userId) ?? null;
        },
        async listLlmApiKeySharers(teamId: string) {
            return input.users.filter((candidate) => candidate.shareLlmApiKey && candidate.teamId === teamId);
        },
    } as unknown as UserService;
    return {manager: new CredentialManagerService(repository, userService), lookups};
}

function credential(provider: LlmProvider, ownerUserId: string, accessToken: string): StoredCredential {
    return {provider, ownerUserId, accessToken};
}

function user(overrides: Partial<TestUser> & {userId: string}): TestUser {
    return {teamId: '', shareLlmApiKey: false, useTeamLlmQuota: false, ...overrides};
}

import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import type {EvalCredentialSeedRequest} from '../overlay/src/eval/eval-request-contracts';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const SERVICE_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-llm-credential.service.ts');

type Stored = {
    provider: 'anthropic' | 'openai';
    ownerUserId: string;
    accessToken: string;
};

type ServiceInstance = {
    seed(request: EvalCredentialSeedRequest): Promise<Record<string, unknown>>;
    preparePrincipal(
        reference: Pick<EvalCredentialSeedRequest, 'provider' | 'runtimeMode' | 'credentialKind'>,
        principalUserId: string,
        principalTeamId?: string,
    ): Promise<Record<string, unknown>>;
};

type ServiceConstructor = new (...args: unknown[]) => ServiceInstance;
type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

let EvalLlmCredentialService: ServiceConstructor;
let credentialOwnerUserId: (provider: 'anthropic' | 'openai') => string;
let credentialOwnerTeamId: (provider: 'anthropic' | 'openai') => string;
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(
                    path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)),
                    parent,
                    isMain,
                    options,
                );
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    const serviceModule = require(SERVICE_MODULE_PATH) as {
        EvalLlmCredentialService: ServiceConstructor;
        credentialOwnerUserId(provider: 'anthropic' | 'openai'): string;
        credentialOwnerTeamId(provider: 'anthropic' | 'openai'): string;
    };
    EvalLlmCredentialService = serviceModule.EvalLlmCredentialService;
    credentialOwnerUserId = serviceModule.credentialOwnerUserId;
    credentialOwnerTeamId = serviceModule.credentialOwnerTeamId;
});

after(() => {
    delete require.cache[SERVICE_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('one seed owner serves two isolated principals and is stored once', async () => {
    const harness = createHarness();
    const initial = claudeSeed();
    const first = await harness.service.seed(initial);
    assert.deepEqual(first, {
        provider: 'claude',
        credentialKind: 'anthropic_api_key',
        ownerUserId: credentialOwnerUserId('anthropic'),
        seeded: 'created',
    });
    assert.doesNotMatch(JSON.stringify(first), /sk-ant/u);
    assert.equal(harness.saveCount(), 1);

    const second = await harness.service.seed(initial);
    assert.equal(second.seeded, 'existing');
    assert.equal(harness.saveCount(), 1);

    const reference = {
        provider: initial.provider,
        runtimeMode: initial.runtimeMode,
        credentialKind: initial.credentialKind,
    } as const;
    const principalA = await harness.service.preparePrincipal(
        reference,
        'eval:principal:a',
        'eval:team:a',
    );
    const principalB = await harness.service.preparePrincipal(
        reference,
        'eval:principal:b',
    );
    assert.deepEqual(principalA, {
        provider: 'claude',
        ownerUserId: 'eval:principal:a',
        source: 'personal',
    });
    assert.deepEqual(principalB, {
        provider: 'claude',
        ownerUserId: 'eval:principal:b',
        source: 'personal',
    });
    assert.deepEqual(harness.resolvedPrincipals(), ['eval:principal:a', 'eval:principal:b']);
    assert.equal(harness.storedKeyFor('eval:principal:a'), initial.accessToken);
    assert.equal(harness.teamFor('eval:principal:a'), 'eval:team:a');
    assert.equal(harness.teamFor('eval:principal:b'), credentialOwnerTeamId('anthropic'));
    assert.equal(harness.sharingFor(credentialOwnerUserId('anthropic')), false);
    assert.equal(harness.sharingFor('eval:principal:a'), false);
    assert.equal(harness.teamQuotaFor('eval:principal:a'), false);
});

void test('a principal cannot be prepared before the provider is seeded', async () => {
    const harness = createHarness();
    const {accessToken: _accessToken, ...reference} = claudeSeed();
    await assert.rejects(
        harness.service.preparePrincipal(reference, 'eval:principal:early'),
        /credentials are not seeded/u,
    );
    assert.equal(harness.saveCount(), 0);
});

void test('a credential owner for another provider cannot become an execution principal', async () => {
    const harness = createHarness();
    const seed = claudeSeed();
    await harness.service.seed(seed);

    await assert.rejects(
        harness.service.preparePrincipal({
            provider: seed.provider,
            runtimeMode: seed.runtimeMode,
            credentialKind: seed.credentialKind,
        }, credentialOwnerUserId('openai')),
        /execution principals must be distinct/u,
    );
});

function createHarness(): {
    service: ServiceInstance;
    storedKeyFor(userId: string): string | undefined;
    saveCount(): number;
    resolvedPrincipals(): string[];
    teamFor(userId: string): string | undefined;
    sharingFor(userId: string): boolean | undefined;
    teamQuotaFor(userId: string): boolean | undefined;
} {
    const storedByOwner = new Map<string, Stored>();
    let saveCount = 0;
    const resolvedPrincipals: string[] = [];
    const teamsByUser = new Map<string, string>();
    const sharing = new Map<string, boolean>();
    const teamQuota = new Map<string, boolean>();
    const repository = {
        findCredential: async (provider: Stored['provider'], ownerUserId: string) =>
            storedByOwner.get(`${provider}:${ownerUserId}`) ?? null,
        saveCredential: async (
            provider: Stored['provider'],
            accessToken: string,
            ownerUserId: string,
        ) => {
            saveCount += 1;
            storedByOwner.set(`${provider}:${ownerUserId}`, {provider, ownerUserId, accessToken});
        },
    };
    const users = {
        getOrCreateCanonical: async (
            userId: string,
            _profile: unknown,
            teamId: string,
        ) => {
            teamsByUser.set(userId, teamId);
            return {userId, teamId};
        },
        setLlmApiKeySharing: async (userId: string, enabled: boolean) => {
            sharing.set(userId, enabled);
        },
        setUseTeamLlmQuota: async (userId: string, enabled: boolean) => {
            teamQuota.set(userId, enabled);
        },
    };
    const teams = {
        ensureSystemTeam: async (teamId: string) => ({teamId, name: teamId}),
    };
    const credentialManager = {
        getCredentialForUser: async (provider: Stored['provider'], userId: string) => {
            resolvedPrincipals.push(userId);
            const stored = storedByOwner.get(`${provider}:${userId}`);
            if (stored === undefined) return null;
            return {
                ...stored,
                ownerUserId: userId,
                source: 'personal' as const,
            };
        },
    };
    return {
        service: new EvalLlmCredentialService(repository, credentialManager, users, teams),
        storedKeyFor: (userId) => storedByOwner.get(`anthropic:${userId}`)?.accessToken,
        saveCount: () => saveCount,
        resolvedPrincipals: () => resolvedPrincipals,
        teamFor: (userId) => teamsByUser.get(userId),
        sharingFor: (userId) => sharing.get(userId),
        teamQuotaFor: (userId) => teamQuota.get(userId),
    };
}

function claudeSeed(): EvalCredentialSeedRequest {
    return {
        provider: 'claude',
        runtimeMode: 'agent',
        credentialKind: 'anthropic_api_key',
        accessToken: 'sk-ant-api03-access',
    };
}

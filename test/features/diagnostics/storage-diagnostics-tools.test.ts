import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import type {z} from 'zod';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {TOOL_METADATA_KEY} from '../../../src/features/mcp/tools/tool-group';
import {StorageDiagnosticsToolGroup} from '../../../src/features/diagnostics/storage-diagnostics-tools.group';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {StorageRecord} from '../../../src/features/storages/contracts/storage.contracts';
import type {StorageService} from '../../../src/features/storages/storage.service';

const CONTEXT: McpToolContext = {
    agentName: 'diagnostics-master',
    userId: 'user-1',
    teamId: 'team-1',
    parentRunId: 42,
};
const DIAGNOSTICS_AGENT_OWNER_ID = `diagnostics-master:user:${
    createHash('sha256').update('diagnostics-master\0user-1').digest('hex')
}`;

void test('storage diagnostics tools are restricted to diagnostics-master and declare mutation risk', () => {
    assertTool('createStorage', 'create_storage', 'mutation', false, 'normal');
    assertTool('listStorages', 'list_storages', 'read', true, undefined);
    assertTool('updateStorage', 'update_storage', 'mutation', false, 'normal');
    assertTool('deleteStorage', 'delete_storage', 'mutation', false, 'critical');
    assertTool('changeStorageOwner', 'change_storage_owner', 'mutation', false, 'critical');
});

void test('create_storage binds agent ownership to a stable user-scoped agent principal and hides backend identifiers', async () => {
    let received: unknown;
    const storage = makeStorage();
    const group = new StorageDiagnosticsToolGroup(
        {
            create: (input: unknown) => {
                received = input;
                return Promise.resolve(storage);
            },
        } as unknown as StorageService,
        userService('user'),
    );

    const result = await group.createStorage({
        name: 'diagnostic-cache',
        description: 'Temporary diagnostics workspace',
        type: 'docker',
        ownerKind: 'agent',
    }, CONTEXT);

    assert.deepEqual(received, {
        requester: {
            userId: 'user-1',
            agentId: DIAGNOSTICS_AGENT_OWNER_ID,
            teamId: 'team-1',
        },
        name: 'diagnostic-cache',
        description: 'Temporary diagnostics workspace',
        type: 'docker',
        owner: {kind: 'agent', id: DIAGNOSTICS_AGENT_OWNER_ID},
    });
    assert.equal('id' in result, false);
    assert.equal('creator' in result, false);
    assert.equal('backendRef' in result, false);
});

void test('storage diagnostics returns canonical checkout metadata with exact refs, SHAs, and receipts', async () => {
    const checkoutMetadata = {
        repositoryIdentity: {provider: 'gitlab', externalId: '42', path: 'team/project'},
        repositoryUrl: 'https://gitlab.example.test/team/project.git',
        baseRef: 'main',
        baseSha: 'a'.repeat(40),
        headRef: 'feature/diagnostics',
        headSha: 'b'.repeat(40),
        lastNpmInstall: {
            requestDigest: `sha256:${'c'.repeat(64)}`,
            path: 'package',
            command: 'ci' as const,
            lockfile: 'package-lock.json' as const,
            inputDigest: `sha256:${'d'.repeat(64)}`,
        },
        lastPublication: {
            requestDigest: `sha256:${'e'.repeat(64)}`,
            path: 'package',
            branch: 'feature/diagnostics',
            committed: true,
            pushed: true,
            commitSha: 'f'.repeat(40),
            connectionBindingRef: `sha256:${'0'.repeat(64)}`,
        },
    };
    const group = new StorageDiagnosticsToolGroup(
        {create: () => Promise.resolve(makeStorage({checkoutMetadata}))} as unknown as StorageService,
        userService('user'),
    );

    const result = await group.createStorage({
        name: 'diagnostic-cache',
        description: 'Temporary diagnostics workspace',
        type: 'docker',
        ownerKind: 'agent',
    }, CONTEXT);

    assert.deepEqual(result.checkoutMetadata, checkoutMetadata);
});

void test('list_storages requires an admin user before enabling global registry access', async () => {
    let listCalled = false;
    const group = new StorageDiagnosticsToolGroup(
        {
            list: () => {
                listCalled = true;
                return Promise.resolve({
                    storages: [],
                    totalCount: 0,
                    limit: 100,
                    offset: 0,
                    hasNextPage: false,
                });
            },
        } as unknown as StorageService,
        userService('user'),
    );

    await assert.rejects(
        group.listStorages({
            access: 'admin',
            limit: 100,
            offset: 0,
        }, CONTEXT),
        /requires an admin user/i,
    );
    assert.equal(listCalled, false);
});

void test('change_storage_owner derives the destination id from context instead of accepting one', async () => {
    let received: unknown;
    const group = new StorageDiagnosticsToolGroup(
        {
            changeOwner: (input: unknown) => {
                received = input;
                return Promise.resolve(makeStorage({owner: {kind: 'team', id: 'team-1'}}));
            },
        } as unknown as StorageService,
        userService('user'),
    );

    await group.changeStorageOwner({
        access: 'accessible',
        storage: {name: 'diagnostic-cache'},
        ownerKind: 'team',
    }, CONTEXT);

    assert.deepEqual(received, {
        requester: {
            userId: 'user-1',
            agentId: DIAGNOSTICS_AGENT_OWNER_ID,
            teamId: 'team-1',
        },
        reference: {name: 'diagnostic-cache'},
        owner: {kind: 'team', id: 'team-1'},
    });
});

void test('storage diagnostics validate every service result before returning it', async () => {
    const invalidStorage = {...makeStorage(), status: 'unexpected'};
    const group = new StorageDiagnosticsToolGroup(
        {
            create: () => Promise.resolve(invalidStorage),
            list: () => Promise.resolve({
                storages: [invalidStorage],
                totalCount: 1,
                limit: 100,
                offset: 0,
                hasNextPage: false,
            }),
            update: () => Promise.resolve(invalidStorage),
            delete: () => Promise.resolve(invalidStorage),
            changeOwner: () => Promise.resolve(invalidStorage),
        } as unknown as StorageService,
        userService('user'),
    );

    await assert.rejects(group.createStorage({
        name: 'diagnostic-cache',
        description: 'Temporary diagnostics workspace',
        type: 'docker',
        ownerKind: 'agent',
    }, CONTEXT));
    await assert.rejects(group.listStorages({
        access: 'accessible',
        limit: 100,
        offset: 0,
    }, CONTEXT));
    await assert.rejects(group.updateStorage({
        access: 'accessible',
        storage: {name: 'diagnostic-cache'},
        description: 'Updated diagnostics workspace',
    }, CONTEXT));
    await assert.rejects(group.deleteStorage({
        access: 'accessible',
        storage: {name: 'diagnostic-cache'},
    }, CONTEXT));
    await assert.rejects(group.changeStorageOwner({
        access: 'accessible',
        storage: {name: 'diagnostic-cache'},
        ownerKind: 'team',
    }, CONTEXT));
});

function assertTool(
    methodName: string,
    name: string,
    effect: 'read' | 'mutation',
    idempotent: boolean,
    approvalFloor: 'normal' | 'critical' | undefined,
): void {
    const metadata = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        StorageDiagnosticsToolGroup.prototype,
        methodName,
    ) as {
        name: string;
        input?: z.ZodType;
        output?: z.ZodType;
        effect?: 'read' | 'mutation';
        idempotent?: boolean;
        surfaces?: readonly ('agent' | 'workflow')[];
        approvalFloor?: 'none' | 'normal' | 'critical';
        approval?: unknown;
        annotations?: {readOnlyHint?: boolean};
        visibility?: {requiresUserContext?: boolean; allowedAgents?: readonly string[]};
    } | undefined;
    assert.ok(metadata);
    assert.equal(metadata.name, name);
    assert.ok(metadata.input);
    assert.ok(metadata.output);
    assert.equal(metadata.effect, effect);
    assert.equal(metadata.idempotent, idempotent);
    assert.deepEqual(metadata.surfaces, ['agent']);
    assert.equal(metadata.approvalFloor, approvalFloor);
    assert.equal(metadata.approval, undefined);
    assert.equal(metadata.annotations?.readOnlyHint, effect === 'read');
    assert.equal(metadata.visibility?.requiresUserContext, true);
    assert.deepEqual(metadata.visibility?.allowedAgents, ['diagnostics-master']);
}

function userService(role: 'user' | 'admin'): UserService {
    return {
        getOrCreateCanonical: () => Promise.resolve({role}),
    } as unknown as UserService;
}

function makeStorage(
    overrides: Partial<StorageRecord> = {},
): StorageRecord {
    return {
        id: '833b1bbd-58fc-48f6-94d0-7e05db170253',
        name: 'diagnostic-cache',
        description: 'Temporary diagnostics workspace',
        type: 'docker',
        owner: {kind: 'agent', id: DIAGNOSTICS_AGENT_OWNER_ID},
        creator: {kind: 'agent', id: DIAGNOSTICS_AGENT_OWNER_ID},
        status: 'active',
        createdAt: new Date('2026-07-25T10:00:00.000Z'),
        updatedAt: new Date('2026-07-25T10:00:00.000Z'),
        deletedAt: null,
        lastUsedAt: null,
        lastError: null,
        checkoutMetadata: null,
        ...overrides,
    };
}

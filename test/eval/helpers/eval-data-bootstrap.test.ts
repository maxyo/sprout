import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserService} from '../../../src/features/identity/users/user.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import type {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {createAppConfig, secret} from '../../helpers/config.helper';
import {initializeConnectionHistory} from '../../helpers/connection-history.helper';

const ROOT = path.resolve(__dirname, '../../..');
const OVERLAY = path.join(ROOT, 'test/eval/overlay/src/eval');
type Resolver = (request: string, parent: NodeModule | undefined, isMain: boolean, options?: {paths?: string[]}) => string;

void test('eval bootstrap persists settings and encrypted owner-managed connections idempotently in the database', async () => {
    const loader = Module as typeof Module & {_resolveFilename: Resolver};
    const original = loader._resolveFilename;
    loader._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY}${path.sep}`)) {
            for (const source of ['features', 'platform', 'shared']) {
                const prefix = `../${source}/`;
                if (request.startsWith(prefix)) return original(path.join(ROOT, 'src', source, request.slice(prefix.length)), parent, isMain, options);
            }
        }
        return original(request, parent, isMain, options);
    };
    const database = new DataSource({type: 'better-sqlite3', database: ':memory:',
        entities: [TeamEntity, UserEntity, IntegrationConnectionEntity], synchronize: true});
    try {
        const Bootstrap = (require(path.join(OVERLAY, 'eval-data-bootstrap.service.ts')) as {
            EvalDataBootstrapService: new(...args: unknown[]) => {onApplicationBootstrap(): Promise<void>};
        }).EvalDataBootstrapService;
        await database.initialize();
        await initializeConnectionHistory(database);
        const config = createAppConfig({integrationEncryptionKey: secret(Buffer.alloc(32, 21).toString('base64'))});
        const teams = new TeamService(database.getRepository(TeamEntity));
        const users = new UserService(database.getRepository(UserEntity), config, {} as UserIdentityService, teams);
        const cipher = new TokenCipherService(config);
        const repository = new IntegrationConnectionRepository(database.getRepository(IntegrationConnectionEntity), cipher);
        const connections = new IntegrationConnectionService(repository, undefined, users);
        const registry = {get: (provider: string) => ({packageBinding: {
            packageName: `@sprout/${provider}`, packageVersion: '1.0.0', credentialSchemaVersion: 1,
            configRevision: 'sha256:' + 'a'.repeat(64),
        }, configSchema: z.record(z.string(), z.union([z.string(), z.number()]))})};
        const bootstrap = new Bootstrap(teams, users, database, connections, registry);
        await bootstrap.onApplicationBootstrap();
        const rows = await database.getRepository(IntegrationConnectionEntity).find();
        const expectedProviders = ['confluence', 'gitlab', 'jira'];
        assert.deepEqual(rows.map(({provider}) => provider).sort(), expectedProviders);
        assert.equal(teams.getSettings('eval')?.language, 'en');
        assert.equal((await users.findByUserId('eval:bootstrap'))?.role, 'owner');
        for (const row of rows) {
            assert.equal(row.ownerKind, 'team'); assert.equal(row.ownerId, 'eval');
            assert.match(row.credentialCiphertext, /^enc:v1:/u);
            assert.ok(!row.credentialCiphertext.includes('eval-token'));
            assert.match(cipher.decrypt(row.credentialCiphertext), /eval-token/u);
            assert.match(cipher.decrypt(row.configCiphertext), /\.eval\.invalid/u);
            assert.deepEqual(JSON.parse(row.grantsJson), {allowedUserIds: ['eval:bootstrap'], allowedWorkflowNames: []});
        }
        const revision = (await teams.require('eval')).revision;
        await bootstrap.onApplicationBootstrap();
        assert.equal((await teams.require('eval')).revision, revision);
        assert.deepEqual((await database.getRepository(IntegrationConnectionEntity).find()).map(({id}) => id).sort(),
            rows.map(({id}) => id).sort());
        const changes = z.array(z.object({total: z.number()})).parse(await database.query('SELECT count(*) AS total FROM integration_connection_changes'));
        assert.equal(changes[0]?.total, expectedProviders.length);
        await teams.ensureSystemTeam('eval-other');
        await users.getOrCreateCanonical('eval:other-user', undefined, 'eval-other');
        assert.deepEqual(await connections.listActive({kind: 'team', id: 'eval'}, 'gitlab', {callerUserId: 'eval:other-user'}), []);
    } finally {
        loader._resolveFilename = original;
        if (database.isInitialized) await database.destroy();
    }
});

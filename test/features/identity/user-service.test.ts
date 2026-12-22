import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {UserIdentityService} from '../../../src/features/identity/users/user-identity.service';
import {UserService} from '../../../src/features/identity/users/user.service';
import {createAppConfig, secret} from '../../helpers/config.helper';

void test('UserService promotes Slack users listed in admin.slackUserIds', async () => {
    await withDatabase(async (dataSource) => {
        const service = makeUserService(dataSource, ['U-admin']);

        const user = await service.getOrCreate('U-admin');

        assert.equal(user.role, 'admin');
        const stored = await dataSource.getRepository(UserEntity).findOneByOrFail({userId: 'U-admin'});
        assert.equal(stored.role, 'admin');
    });
});

void test('UserService preserves DB-admin when removed from bootstrap list', async () => {
    await withDatabase(async (dataSource) => {
        const promotedService = makeUserService(dataSource, ['U-admin']);
        await promotedService.getOrCreate('U-admin');

        const demotingService = makeUserService(dataSource, []);
        const user = await demotingService.getOrCreate('U-admin');

        assert.equal(user.role, 'admin');
        const stored = await dataSource.getRepository(UserEntity).findOneByOrFail({userId: 'U-admin'});
        assert.equal(stored.role, 'admin');
    });
});

void test('UserService preserves non-Slack roles when admin.slackUserIds changes', async () => {
    await withDatabase(async (dataSource) => {
        await dataSource.getRepository(UserIdentityEntity).save({
            channel: 'telegram',
            externalId: '42',
            userId: 'telegram:42',
        });
        await dataSource.getRepository(UserEntity).save({
            userId: 'telegram:42',
            role: 'admin',
            teamId: 'default',
        });

        const service = makeUserService(dataSource, []);
        const user = await service.getOrCreateForChannel('telegram', '42');

        assert.equal(user.role, 'admin');
    });
});

void test('UserService keeps case-distinct team IDs isolated for LLM quota sharing', async () => {
    await withDatabase(async (dataSource) => {
        const repo = dataSource.getRepository(UserEntity);
        await dataSource.getRepository(TeamEntity).save([
            {teamId: 'Platform', name: 'Platform'},
            {teamId: 'platform', name: 'platform'},
            {teamId: 'payments', name: 'Payments'},
        ]);
        await repo.save([
            {userId: 'U-sharer-1', role: 'user', teamId: 'Platform', shareLlmApiKey: true},
            {userId: 'U-sharer-2', role: 'user', teamId: 'platform', shareLlmApiKey: true},
            {userId: 'U-private', role: 'user', teamId: 'platform', shareLlmApiKey: false},
            {userId: 'U-other-team', role: 'user', teamId: 'payments', shareLlmApiKey: true},
        ]);

        const service = makeUserService(dataSource, []);
        const sharers = await service.listLlmApiKeySharers('Platform');

        assert.deepEqual(
            sharers.map((user) => user.userId).sort(),
            ['U-sharer-1'],
        );
        assert.deepEqual(await service.listLlmApiKeySharers('   '), []);
    });
});

void test('UserService persists Slack onboarding completion on the canonical user', async () => {
    await withDatabase(async (dataSource) => {
        const service = makeUserService(dataSource, []);
        await service.getOrCreateCanonical('U-new', undefined, 'default');
        const created = await service.getOrCreate('U-new');
        assert.equal(created.onboardingCompletedAt, null);

        await service.markOnboardingCompleted('U-new');

        const stored = await dataSource.getRepository(UserEntity).findOneByOrFail({userId: 'U-new'});
        assert.ok(stored.onboardingCompletedAt instanceof Date);
    });
});

void test('UserService validates and refreshes the canonical user timezone', async () => {
    await withDatabase(async (dataSource) => {
        const service = makeUserService(dataSource, []);
        await service.getOrCreateCanonical('U-timezone', undefined, 'default');
        const created = await service.getOrCreateForChannel('slack', 'U-timezone', {
            name: 'Alice',
            timezone: 'Europe/Nicosia',
        });
        assert.equal(created.timezone, 'Europe/Nicosia');

        const refreshed = await service.getOrCreateCanonical(created.userId, {
            timezone: 'Asia/Tbilisi',
        });
        assert.equal(refreshed.name, 'Alice');
        assert.equal(refreshed.timezone, 'Asia/Tbilisi');
        assert.equal(
            (await dataSource.getRepository(UserEntity).findOneByOrFail({userId: created.userId}))
                .timezone,
            'Asia/Tbilisi',
        );

        await assert.rejects(
            service.getOrCreateCanonical(created.userId, {timezone: 'Mars/Olympus'}),
            /Invalid IANA timezone/u,
        );
        assert.equal(
            (await dataSource.getRepository(UserEntity).findOneByOrFail({userId: created.userId}))
                .timezone,
            'Asia/Tbilisi',
        );
    });
});

async function withDatabase(run: (dataSource: DataSource) => Promise<void>): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-user-service-'));
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: path.join(tmpDir, 'users.sqlite'),
        entities: [UserEntity, TeamEntity, UserIdentityEntity],
        synchronize: true,
        migrationsRun: false,
    });
    await dataSource.initialize();
    await dataSource.getRepository(TeamEntity).save({teamId: 'default', name: 'Default'});

    try {
        await run(dataSource);
    } finally {
        await dataSource.destroy();
        fs.rmSync(tmpDir, {recursive: true, force: true});
    }
}

function makeUserService(dataSource: DataSource, adminSlackUserIds: string[]): UserService {
    const service = new UserService(
        dataSource.getRepository(UserEntity),
        createAppConfig({adminSlackUserIds: secret(adminSlackUserIds)}),
        new UserIdentityService(dataSource.getRepository(UserIdentityEntity)),
        new TeamService(dataSource.getRepository(TeamEntity)),
    );
    service.onModuleInit();
    return service;
}

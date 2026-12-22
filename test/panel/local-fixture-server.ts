import 'reflect-metadata';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Test} from '@nestjs/testing';
import type {NestExpressApplication} from '@nestjs/platform-express';
import {AppModule} from '../../src/app/app.module';
import {AppConfig} from '../../src/platform/config/app.config';
import {initDataSource} from '../../src/platform/persistence/data-source';
import {TeamEntity} from '../../src/features/identity/users/team.entity';
import {UserEntity} from '../../src/features/identity/users/user.entity';
import {PanelPasswordCredentialEntity} from '../../src/features/panel/auth/panel-auth.entities';
import {PanelPasswordHasher} from '../../src/features/panel/auth/panel-password-hasher';
import {PANEL_ASSETS_DIRECTORY} from '../../src/features/panel/panel.tokens';
import {createAppConfig} from '../helpers/config.helper';
import {seedPanelVisualFixture} from './local-fixture-data';

async function main(): Promise<void> {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprout-panel-local-'));
    const port = 3196;
    const config = createAppConfig({appHttpPort: port, panelEnabled: true,
        panelPublicUrl: `http://127.0.0.1:${port}`, logFileEnabled: false,
        storagePath: path.join(directory, 'app.sqlite'), memoryStoragePath: path.join(directory, 'memory.sqlite'),
        llmRuntimeSessionsDir: path.join(directory, 'sessions'), builtInAgentsPath: path.resolve('agents'),
        slackEnabled: false, telegramEnabled: false, memoryFormationMode: 'off', memoryEmbeddingEnabled: false,
        memoryRetentionEnabled: false, historyCleanupEnabled: false, mcpExternalServers: [], mcpServers: [],
    });
    const database = await initDataSource(config.storagePath);
    const password = randomBytes(24).toString('base64url');
    const passwordHash = await new PanelPasswordHasher().hash(password);
    for (const teamId of ['local-a', 'local-b']) {
        await database.getRepository(TeamEntity).save({teamId, name: `Test ${teamId}`, settingsJson: '{}', revision: 1});
        for (const role of ['admin', 'owner', 'user'] as const) {
            const userId = `${teamId}-${role}`;
            await database.getRepository(UserEntity).save({userId, teamId, name: userId, role, active: true, revision: 1});
            await database.getRepository(PanelPasswordCredentialEntity).save({userId, username: userId, passwordHash, revision: 1, changedAt: new Date()});
        }
    }
    await database.destroy();
    await writeFile(path.join(directory, 'credentials.json'), JSON.stringify({username: 'local-a-admin', password}), {mode: 0o600});
    const assets = path.resolve('dist/panel');
    const module = await Test.createTestingModule({imports: [AppModule]}).overrideProvider(AppConfig).useValue(config)
        .overrideProvider(PANEL_ASSETS_DIRECTORY).useValue(assets).compile();
    const app = module.createNestApplication<NestExpressApplication>({rawBody: true});
    app.useStaticAssets(assets, {prefix: '/panel', index: false, redirect: false});
    await app.listen(port, '127.0.0.1');
    await writeFile(path.join(directory, 'demo.json'), JSON.stringify(await seedPanelVisualFixture(app)));
    process.stdout.write(`LOCAL_PANEL_FIXTURE ${JSON.stringify({url: config.panelPublicUrl, directory})}\n`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {void app.close().then(() => process.exit(0));});
}

void main().catch((error: unknown) => {process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`); process.exit(1);});

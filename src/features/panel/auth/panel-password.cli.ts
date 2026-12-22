import 'reflect-metadata';
import {stat} from 'node:fs/promises';
import {AppConfig, validateAppConfig} from '../../../platform/config/app.config';
import {loadConfigFile, populateConfig} from '../../../platform/config/config-loader';
import {initDataSource} from '../../../platform/persistence/data-source';
import {serializeSqliteTransactions} from '../../../platform/persistence/sqlite-transaction-serializer';
import {PanelPasswordBootstrapSchema} from './panel-auth.contracts';
import {PanelPasswordHasher} from './panel-password-hasher';
import {PanelPasswordService} from './panel-password.service';

async function main(): Promise<void> {
    if (process.argv.length > 2 || process.stdin.isTTY) throw new Error('Supply one JSON object through stdin; command-line credentials are not accepted.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const raw of process.stdin) {
        const chunk: unknown = raw;
        if (!Buffer.isBuffer(chunk)) throw new Error('Expected a UTF-8 JSON input stream.');
        size += chunk.length;
        if (size > 8192) throw new Error('Password setup input exceeds the size limit.');
        chunks.push(chunk);
    }
    const input = PanelPasswordBootstrapSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!input.success) throw new Error('Supply an existing userId, a valid username, and a password of 12–256 characters.');
    const config = validateAppConfig(populateConfig(new AppConfig(), loadConfigFile(process.env.CONFIG_FILE)));
    if (!(await stat(config.storagePath)).isFile()) throw new Error('The configured existing Sprout database was not found.');
    const database = await initDataSource(config.storagePath);
    serializeSqliteTransactions(database);
    try {
        await new PanelPasswordService(database, new PanelPasswordHasher()).bootstrap(input.data);
        process.stdout.write(`${JSON.stringify({ok: true, userId: input.data.userId, username: input.data.username})}\n`);
    } finally { await database.destroy(); }
}

if (require.main === module) {
    void main().catch(() => {
        process.stderr.write('Password setup failed. Check stdin fields, the configured existing database, administrator userId and username availability. No password was logged.\n');
        process.exitCode = 1;
    });
}

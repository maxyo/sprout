import type {DataSource} from 'typeorm';
import {AddConnectionHistory1789602000000} from '../../src/platform/persistence/migrations/1789602000000-add-connection-history';

export async function initializeConnectionHistory(dataSource: DataSource): Promise<void> {
    const runner = dataSource.createQueryRunner();
    try {
        if (await runner.hasTable('integration_invocations')) return;
        if (!await runner.hasTable('integration_oauth_states')) await runner.query('CREATE TABLE integration_oauth_states (state TEXT PRIMARY KEY)');
        await new AddConnectionHistory1789602000000().up(runner);
    } finally { await runner.release(); }
}

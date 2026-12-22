import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Injectable, Module} from '@nestjs/common';
import {MODULE_METADATA} from '@nestjs/common/constants';
import {Test} from '@nestjs/testing';
import {
    InstalledSproutPackageRegistry,
    InstalledSproutPackagesModule,
    IntegrationsModule,
} from '../../../src/features/integrations';
import {AgentConfigsModule} from '../../../src/features/agent-configs/agent-configs.module';
import {WorkflowModule} from '../../../src/features/workflows/workflow.module';

@Injectable()
class InstalledPackageRegistryConsumer {
    public constructor(
        public readonly installedPackages: InstalledSproutPackageRegistry,
    ) {}
}

@Module({
    imports: [IntegrationsModule],
    providers: [InstalledPackageRegistryConsumer],
})
class InstalledPackagesHostTestModule {}

void test('host graph imports and exports the complete installed Sprout package set', async () => {
    const moduleRef = await Test.createTestingModule({
        imports: [InstalledPackagesHostTestModule],
    }).compile();
    await moduleRef.init();

    const installedPackages = moduleRef.get(InstalledPackageRegistryConsumer)
        .installedPackages
        .getSnapshot();
    assert.deepEqual(
        installedPackages.map((installed) => installed.metadata.name),
        [
            '@sprout/analysis',
            '@sprout/calendar',
            '@sprout/confluence',
            '@sprout/core',
            '@sprout/database',
            '@sprout/jira',
            '@sprout/qa',
            '@sprout/rabbitmq',
            '@sprout/scm',
        ],
    );
    assert.deepEqual(
        installedPackages
            .filter((installed) => installed.metadata.agents !== undefined)
            .map((installed) => [installed.metadata.name, installed.metadata.agents?.directory]),
        [
            ['@sprout/calendar', 'agents'],
            ['@sprout/confluence', 'agents'],
            ['@sprout/database', 'agents'],
            ['@sprout/jira', 'agents'],
            ['@sprout/rabbitmq', 'agents'],
            ['@sprout/scm', 'agents'],
        ],
    );

    await moduleRef.close();
});

void test('WorkflowModule imports the installed package registry scope', () => {
    const imports = Reflect.getMetadata(
        MODULE_METADATA.IMPORTS,
        WorkflowModule,
    ) as readonly unknown[] | undefined;

    assert.equal(imports?.includes(InstalledSproutPackagesModule), true);
});

void test('AgentConfigsModule imports the installed package registry scope', () => {
    const imports = Reflect.getMetadata(
        MODULE_METADATA.IMPORTS,
        AgentConfigsModule,
    ) as readonly unknown[] | undefined;

    assert.equal(imports?.includes(InstalledSproutPackagesModule), true);
});

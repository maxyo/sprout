import {AppConfig, validateAppConfig} from '../../platform/config/app.config';
import {loadConfigFile, populateConfig} from '../../platform/config/config-loader';
import {INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE} from '../integrations/packages/installed-sprout-packages.module';
import {materializePackageModules} from '../workflows/catalog/package-module-loader';
import {loadWorkflowPackage} from '../workflows/catalog/workflow-package-discovery';
import {buildMemoryGraphDefinitions, type MemoryGraphDefinitions} from './memory-graph-definitions';

export type MemoryCliContext = Readonly<{
    config: AppConfig;
    definitions: MemoryGraphDefinitions;
}>;

/**
 * Loads only configuration and the read-only package catalogue needed by memory
 * maintenance commands. No Nest application context means no workflow, outbox,
 * formation, retention, schedule, or channel worker can start as a side effect.
 */
export function loadMemoryCliContext(): MemoryCliContext {
    const config = validateAppConfig(populateConfig(
        new AppConfig(),
        loadConfigFile(process.env.CONFIG_FILE),
    ));
    const materialized = materializePackageModules(
        INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE.map(({packageRoot}) =>
            loadWorkflowPackage(packageRoot)),
    );
    return Object.freeze({
        config,
        definitions: buildMemoryGraphDefinitions(materialized.registries),
    });
}

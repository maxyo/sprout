import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {z} from 'zod';
import {loadConfigFile, populateConfig, type RawConfig} from '../../../platform/config/config-loader';
import {EnabledPackagesSchema, PackagesConfig} from '../../../platform/config/packages.config';
import {resolveInstalledSproutPackageImport, type InstalledSproutPackageImport} from './installed-sprout-package-registry.service';

const hostRequire = createRequire(__filename);
const HostPackageSchema = z.looseObject({dependencies: z.record(z.string(), z.string())});
const PackageExportsSchema = z.looseObject({SproutPackageModule: z.unknown()});

export function configuredPackageNames(raw: RawConfig, env: NodeJS.ProcessEnv, dependencies: Readonly<Record<string, string>>): readonly string[] {
    const config = populateConfig(new PackagesConfig(), raw, env);
    return EnabledPackagesSchema.parse(config.enabledPackages
        ?? Object.keys(dependencies).filter((name) => name.startsWith('@sprout/') && name !== '@sprout/sdk').sort());
}

export function loadConfiguredSproutPackageImports(
    raw: RawConfig = loadConfigFile(process.env.CONFIG_FILE),
    env: NodeJS.ProcessEnv = process.env,
): readonly InstalledSproutPackageImport[] {
    const manifestPath = path.resolve(__dirname, '../../../../package.json');
    const manifest = HostPackageSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown);
    const names = configuredPackageNames(raw, env, manifest.dependencies);
    return Object.freeze(names.map((name) => {
        try {
            const exports = PackageExportsSchema.parse(hostRequire(name) as unknown);
            return resolveInstalledSproutPackageImport(name, exports.SproutPackageModule);
        } catch (error) {
            throw Object.assign(new Error(`Cannot load configured Sprout package "${name}". Check that it is installed and exports a valid SproutPackageModule.`), {cause: error});
        }
    }));
}

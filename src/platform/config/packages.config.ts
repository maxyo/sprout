import {z} from 'zod';
import {ConfigValue} from './config-value';

export const EnabledPackagesSchema = z.array(z.string().regex(
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u,
    'Expected an installed npm package name, without a path or version suffix.',
)).max(128).refine((names) => new Set(names).size === names.length, {
    message: 'Enabled package names must be unique.',
});

export function parseEnabledPackages(value: string): string[] {
    return EnabledPackagesSchema.parse(JSON.parse(value) as unknown);
}

export class PackagesConfig {
    @ConfigValue('packages.enabled', {
        transformer: parseEnabledPackages,
        transformNative: true,
    })
    public readonly enabledPackages?: string[];
}

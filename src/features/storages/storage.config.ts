import {z} from 'zod';

const DockerDriverOptionKeySchema = z.string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

const DockerVolumeDriverSchema = z.string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/);

export const DockerStorageConfigSchema = z.object({
    driver: DockerVolumeDriverSchema.default('local'),
    driverOptions: z.record(DockerDriverOptionKeySchema, z.string().max(2_048)).default({}),
}).strict().superRefine((value, ctx) => {
    if (Object.keys(value.driverOptions).length > 64) {
        ctx.addIssue({
            code: 'custom',
            path: ['driverOptions'],
            message: 'storages.docker.driverOptions cannot contain more than 64 entries.',
        });
    }
});

export const DEFAULT_DOCKER_STORAGE_CONFIG = DockerStorageConfigSchema.parse({});

export type DockerStorageConfig = z.infer<typeof DockerStorageConfigSchema>;

export function parseDockerStorageConfig(value: unknown): DockerStorageConfig {
    return DockerStorageConfigSchema.parse(value);
}

export const STORAGE_PROCESSOR_NETWORK_MODES = ['host', 'bridge', 'none'] as const;

const StorageProcessorNetworkModeSchema = z.enum(STORAGE_PROCESSOR_NETWORK_MODES);

export type StorageProcessorNetworkMode = z.infer<typeof StorageProcessorNetworkModeSchema>;

export const DEFAULT_STORAGE_PROCESSOR_NETWORK_MODE: StorageProcessorNetworkMode = 'host';

export function parseStorageProcessorNetworkMode(
    value: string,
    key = 'storages.processorNetworkMode',
): StorageProcessorNetworkMode {
    const parsed = StorageProcessorNetworkModeSchema.safeParse(value.trim());
    if (!parsed.success) {
        throw new Error(`${key} must be one of: ${STORAGE_PROCESSOR_NETWORK_MODES.join(', ')}.`);
    }
    return parsed.data;
}

export const STORAGE_NPM_CACHE_VOLUME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export const STORAGE_NPM_CACHE_TARGET = '/npm-cache';

export const DEFAULT_STORAGE_NPM_CACHE_VOLUME = 'sprout-npm-cache';

const StorageNpmCacheVolumeSchema = z.string()
    .trim()
    .max(255)
    .refine(
        (value) => value.length === 0 || STORAGE_NPM_CACHE_VOLUME_PATTERN.test(value),
        {message: 'invalid'},
    );

export function parseStorageNpmCacheVolume(
    value: string,
    key = 'storages.npmCacheVolume',
): string {
    const parsed = StorageNpmCacheVolumeSchema.safeParse(value);
    if (!parsed.success) {
        throw new Error(
            `${key} must be a Docker volume name matching`
            + ` ${STORAGE_NPM_CACHE_VOLUME_PATTERN.source} (max 255 characters),`
            + ' or empty to disable the shared npm cache.',
        );
    }
    return parsed.data;
}

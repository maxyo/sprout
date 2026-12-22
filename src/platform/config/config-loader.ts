import {readFileSync} from 'node:fs';
import {getConfigFields, Secret, type ConfigFieldMeta} from './config-value';

/**
 * Native config loader: reads a single JSON config file (path from CONFIG_FILE,
 * default ./config.json) and populates an instance based on its
 * `@ConfigValue` metadata. Per key, an environment variable override takes
 * precedence over the file. Type coercion / transformers / defaults / secret
 * wrapping happen here; range/enum/required validation stays in class-validator
 * (`validateAppConfig`).
 *
 * File keys are always namespaced as `sprout/<key>`. Environment overrides are
 * intentionally key-based because environment variables are already process-scoped.
 */

export type RawConfig = Record<string, unknown>;

export const APP_CONFIG_NAMESPACE = 'sprout';

export function loadConfigFile(filePath: string | undefined): RawConfig {
    const resolved = filePath && filePath.trim().length > 0 ? filePath.trim() : './config.json';
    try {
        const raw = readFileSync(resolved, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Config file ${resolved} must contain a JSON object.`);
        }
        return parsed as RawConfig;
    } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code === 'ENOENT') return {};
        throw new Error(`Failed to read config file ${resolved}: ${err.message}`);
    }
}

export function resolveAppName(raw: RawConfig, env: NodeJS.ProcessEnv): string {
    void raw;
    void env;
    return APP_CONFIG_NAMESPACE;
}

export function populateConfig<T extends object>(
    instance: T,
    raw: RawConfig,
    env: NodeJS.ProcessEnv = process.env,
): T {
    rejectLegacyTeamConfig(raw, env);
    const fields = getConfigFields(instance.constructor);
    const target = instance as Record<string, unknown>;
    for (const field of fields) {
        target[field.propertyKey] = resolveField(field, raw, env);
    }
    return instance;
}

function resolveField(field: ConfigFieldMeta, raw: RawConfig, env: NodeJS.ProcessEnv): unknown {
    const {options} = field;
    const rawValue = lookupRaw(field.key, raw, env);
    const value = coerce(rawValue, field.key, options);
    const resolved = value === undefined ? cloneDefault(options.default) : value;
    return options.secret ? new Secret(resolved) : resolved;
}

function lookupRaw(key: string, raw: RawConfig, env: NodeJS.ProcessEnv): unknown {
    const envName = configKeyToEnvName(key);
    const fromEnv = env[envName];
    if (fromEnv !== undefined) return fromEnv;
    if (Object.prototype.hasOwnProperty.call(raw, `${APP_CONFIG_NAMESPACE}/${key}`)) {
        return raw[`${APP_CONFIG_NAMESPACE}/${key}`];
    }
    return undefined;
}

function coerce(rawValue: unknown, key: string, options: ConfigValueOptionsLike): unknown {
    if (rawValue === undefined) return undefined;
    if (typeof rawValue === 'string' && rawValue.trim().length === 0 && !options.transformer) {
        return undefined;
    }

    // Native object/array values bypass
    // the string transformer to avoid JSON.parse on a stringified object.
    if (options.transformer) {
        if (!options.transformNative && rawValue !== null && typeof rawValue === 'object') return rawValue;
        return options.transformer(stringify(rawValue), key);
    }

    if (options.type === 'integer') return parseIntegerConfigValue(rawValue, key);
    if (options.type === Number) return parseFiniteConfigNumber(rawValue, key);
    if (options.type === Boolean) return stringify(rawValue).trim().toLowerCase() === 'true';
    return typeof rawValue === 'string' ? rawValue : stringify(rawValue);
}

function parseFiniteConfigNumber(value: unknown, key: string): number {
    const source = stringify(value).trim();
    const parsed = Number(source);
    if (!source || !Number.isFinite(parsed)) {
        throw new Error(`${key} must be a finite number.`);
    }
    return parsed;
}

function parseIntegerConfigValue(value: unknown, key: string): number {
    const parsed = parseFiniteConfigNumber(value, key);
    if (!Number.isInteger(parsed)) {
        throw new Error(`${key} must be an integer.`);
    }
    return parsed;
}

function stringify(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return JSON.stringify(value);
}

function cloneDefault(value: unknown): unknown {
    if (Array.isArray(value)) return [...(value as unknown[])];
    if (value !== null && typeof value === 'object') return {...(value as Record<string, unknown>)};
    return value;
}

export function configKeyToEnvName(key: string): string {
    return key
        .split('.')
        .map((segment) => segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))
        .join('_')
        .toUpperCase();
}

type ConfigValueOptionsLike = ConfigFieldMeta['options'];

export function rejectLegacyTeamConfig(raw: RawConfig, env: NodeJS.ProcessEnv = process.env): void {
    const keys = Object.keys(raw).filter((key) => /^sprout\/team\./u.test(key) || key === 'sprout/integrations.connections');
    const environmentKeys = Object.keys(env).filter((key) => /^TEAM_.+_(PROMPT|LANGUAGE|CREDENTIALS|MODULES|PERMISSIONS)$/u.test(key) || key === 'INTEGRATIONS_CONNECTIONS');
    for (const value of [raw['sprout/modules'], env.MODULES_CONFIG]) {
        let parsed: unknown = value;
        if (typeof value === 'string') {
            try { parsed = JSON.parse(value) as unknown; }
            catch { throw new Error('Module configuration must be valid JSON.'); }
        }
        if (parsed !== null && typeof parsed === 'object' && 'teams' in parsed) {
            keys.push('modules.teams');
        }
    }
    if (keys.length + environmentKeys.length > 0) {
        throw new Error(`legacy_team_config: import team settings and connections into the database, then remove these keys: ${[...keys, ...environmentKeys].join(', ')}`);
    }
}

import {z} from 'zod';
import {
    PackageInvocationConfigSnapshotSchema as SdkPackageInvocationConfigSnapshotSchema,
    type PackageInvocationConfigSnapshot as SdkPackageInvocationConfigSnapshot,
} from '@sprout/sdk';
import {
    stableSha256,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../engine/common';
import type {
    LoadedPackageModule,
    PackageModuleArtifactSnapshot,
} from './package-module-loader';

const PackageNameSchema = z.string()
    .min(1)
    .max(214)
    .regex(
        /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u,
        'Expected a valid lowercase npm package name.',
    );

const PackageInvocationConfigSourceSchema = z.record(
    PackageNameSchema,
    z.unknown(),
);

export const PackageInvocationConfigSnapshotSchema =
    SdkPackageInvocationConfigSnapshotSchema;

export type PackageInvocationConfigSource = Readonly<Record<string, unknown>>;
export type PackageInvocationConfigSnapshot = Readonly<
    SdkPackageInvocationConfigSnapshot
>;

export function parsePackageInvocationConfigSource(
    raw: string,
    key = 'workflow.catalog.packageConfigs',
): PackageInvocationConfigSource {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw) as unknown;
    } catch {
        throw new Error(`${key} must be valid JSON.`);
    }
    const result = PackageInvocationConfigSourceSchema.safeParse(parsed);
    if (!result.success) {
        throw new Error(
            `${key} is invalid: `
            + result.error.issues.map((issue) =>
                `${issue.path.join('.') || '<root>'}: ${issue.message}`
            ).join('; '),
        );
    }
    return Object.freeze({...result.data});
}

export function preparePackageInvocationConfigSnapshots(
    modules: readonly LoadedPackageModule[],
    source: PackageInvocationConfigSource,
): readonly PackageInvocationConfigSnapshot[] {
    const modulesByName = new Map(modules.map((module) => [module.packageName, module]));
    for (const packageName of Object.keys(source).sort()) {
        if (!modulesByName.has(packageName)) {
            throw new Error(
                `Package invocation config names unavailable package "${packageName}".`,
            );
        }
    }

    const snapshots: PackageInvocationConfigSnapshot[] = [];
    for (const module of [...modules].sort((left, right) =>
        left.packageName.localeCompare(right.packageName)
    )) {
        const schema = module.definition.invocation?.config;
        const configured = Object.prototype.hasOwnProperty.call(source, module.packageName);
        if (schema === undefined) {
            if (configured) {
                throw new Error(
                    `Package "${module.packageName}" does not declare invocation config.`,
                );
            }
            continue;
        }
        const parsed = schema.safeParse(configured ? source[module.packageName] : undefined);
        if (!parsed.success) {
            throw new Error(
                `Package "${module.packageName}" invocation config is invalid: `
                + parsed.error.issues.map((issue) =>
                    `${issue.path.join('.') || '<root>'} (${issue.code})`
                ).join('; '),
            );
        }
        const config = WorkflowValueSchema.safeParse(parsed.data);
        if (!config.success) {
            throw new Error(
                `Package "${module.packageName}" invocation config must resolve to JSON: `
                + config.error.issues.map((issue) =>
                    `${issue.path.join('.') || '<root>'} (${issue.code})`
                ).join('; '),
            );
        }
        const schemaRevision = module.invocation?.configRevision;
        if (schemaRevision === undefined) {
            throw new Error(
                `Package "${module.packageName}" invocation config schema is unavailable.`,
            );
        }
        snapshots.push(parsePackageInvocationConfigSnapshot({
            packageName: module.packageName,
            packageVersion: module.packageVersion,
            artifactDigest: module.artifactDigest,
            schemaRevision,
            configRevision: packageConfigRevision(
                schemaRevision,
                config.data,
                module.definition.invocation?.configSecretFields ?? [],
            ),
            config: config.data,
        }));
    }
    return Object.freeze(snapshots);
}

export function parsePackageInvocationConfigSnapshot(
    value: unknown,
): PackageInvocationConfigSnapshot {
    const parsed = PackageInvocationConfigSnapshotSchema.parse(value);
    return Object.freeze({
        ...parsed,
        config: freezeWorkflowValue(parsed.config),
    });
}

export function resolvePackageInvocationConfig(
    module: LoadedPackageModule,
    snapshots: readonly PackageInvocationConfigSnapshot[],
): WorkflowValue | undefined {
    const matches = snapshots.filter((snapshot) =>
        snapshot.packageName === module.packageName
        && snapshot.packageVersion === module.packageVersion
        && snapshot.artifactDigest === module.artifactDigest
    );
    const configSchema = module.definition.invocation?.config;
    const schemaRevision = module.invocation?.configRevision;
    if (configSchema === undefined) {
        if (matches.length > 0) {
            throw new Error(
                `Package "${module.packageName}" has config bound without a config schema.`,
            );
        }
        return undefined;
    }
    if (matches.length !== 1 || schemaRevision === undefined) {
        throw new Error(
            `Package "${module.packageName}" requires one exact invocation config snapshot.`,
        );
    }
    const snapshot = matches[0];
    if (snapshot.schemaRevision !== schemaRevision) {
        throw new Error(
            `Package "${module.packageName}" invocation config schema revision does not match.`,
        );
    }
    const expectedRevision = packageConfigRevision(
        schemaRevision,
        snapshot.config,
        module.definition.invocation?.configSecretFields ?? [],
    );
    if (snapshot.configRevision !== expectedRevision) {
        throw new Error(
            `Package "${module.packageName}" invocation config revision does not match.`,
        );
    }
    return snapshot.config;
}

export function selectPackageInvocationConfigSnapshots(
    snapshots: readonly PackageInvocationConfigSnapshot[],
    artifacts: readonly PackageModuleArtifactSnapshot[],
): readonly PackageInvocationConfigSnapshot[] {
    const artifactKeys = new Set(artifacts.map((artifact) => exactPackageKey(artifact)));
    const selected = snapshots.filter((snapshot) => artifactKeys.has(exactPackageKey(snapshot)));
    for (const artifact of artifacts) {
        const requiresConfig = artifact.runtime.invocation?.schemas.config !== undefined;
        const matches = selected.filter((snapshot) =>
            exactPackageKey(snapshot) === exactPackageKey(artifact)
        );
        if (!requiresConfig && matches.length === 0) continue;
        if (
            !requiresConfig
            || matches.length !== 1
            || matches[0].schemaRevision !== artifact.runtime.invocation.configRevision
        ) {
            throw new Error(
                `Package "${artifact.packageName}" has no exact active invocation config.`,
            );
        }
    }
    return Object.freeze(selected.map(parsePackageInvocationConfigSnapshot));
}

export function projectPublicPackageConfig(
    config: unknown,
    secretFields: readonly string[],
): WorkflowValue {
    const cloned = cloneWorkflowValue(WorkflowValueSchema.parse(config));
    if (typeof cloned !== 'object' || cloned === null || Array.isArray(cloned)) {
        return cloned;
    }
    for (const field of secretFields) {
        const segments = field.split('.').filter((segment) => segment.length > 0);
        if (segments.length === 0) continue;
        let owner: Record<string, WorkflowValue> | null = cloned;
        for (const segment of segments.slice(0, -1)) {
            const currentOwner: Record<string, WorkflowValue> = owner;
            const nested: WorkflowValue | undefined = currentOwner[segment];
            if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) {
                owner = null;
                break;
            }
            owner = nested;
        }
        if (owner !== null) Reflect.deleteProperty(owner, segments.at(-1) as string);
    }
    return cloned;
}

function packageConfigRevision(
    schemaRevision: string,
    config: WorkflowValue,
    secretFields: readonly string[],
): string {
    return stableSha256({
        schemaRevision,
        config: projectPublicPackageConfig(config, secretFields),
    });
}

function exactPackageKey(
    value: Pick<
        PackageInvocationConfigSnapshot | PackageModuleArtifactSnapshot,
        'packageName' | 'packageVersion' | 'artifactDigest'
    >,
): string {
    return `${value.packageName}\u0000${value.packageVersion}\u0000${value.artifactDigest}`;
}

function freezeWorkflowValue(value: WorkflowValue): WorkflowValue {
    if (Array.isArray(value)) {
        return Object.freeze(value.map(freezeWorkflowValue)) as WorkflowValue;
    }
    if (typeof value !== 'object' || value === null) return value;
    return Object.freeze(Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, freezeWorkflowValue(nested)]),
    ));
}

function cloneWorkflowValue(value: WorkflowValue): WorkflowValue {
    if (Array.isArray(value)) return value.map(cloneWorkflowValue);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, cloneWorkflowValue(nested)]),
    );
}

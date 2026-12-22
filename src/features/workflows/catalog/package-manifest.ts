import path from 'node:path';
import {z} from 'zod';

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const SEMVER_CORE_PATTERN = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const SEMVER_PRERELEASE_IDENTIFIER_PATTERN = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_PRERELEASE_PATTERN =
    `(?:${SEMVER_PRERELEASE_IDENTIFIER_PATTERN})(?:\\.${SEMVER_PRERELEASE_IDENTIFIER_PATTERN})*`;
const SEMVER_BUILD_PATTERN = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const SEMVER_VERSION_PATTERN =
    `${SEMVER_CORE_PATTERN}(?:-${SEMVER_PRERELEASE_PATTERN})?(?:\\+${SEMVER_BUILD_PATTERN})?`;
const SEMVER_COMPARATOR_PATTERN = `(?:\\^|~|>=|<=|>|<|=)?${SEMVER_VERSION_PATTERN}`;
const SEMVER_COMPARATOR_CLAUSE_PATTERN =
    `(?:\\*|${SEMVER_COMPARATOR_PATTERN})(?:\\s+${SEMVER_COMPARATOR_PATTERN})*`;
const SEMVER_RANGE_PATTERN = new RegExp(
    `^${SEMVER_COMPARATOR_CLAUSE_PATTERN}(?:\\s*\\|\\|\\s*${SEMVER_COMPARATOR_CLAUSE_PATTERN})*$`,
    'u',
);
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z\d+.-]*:/u;

export const PACKAGE_JSON_FILE = 'package.json';

const PackageNameSchema = z
    .string()
    .min(1)
    .max(214)
    .regex(NPM_PACKAGE_NAME_PATTERN, 'Expected a valid lowercase npm package name.');

const PackageVersionSchema = z
    .string()
    .regex(new RegExp(`^${SEMVER_VERSION_PATTERN}$`, 'u'), 'Expected a valid semantic version.');

const DependencyRangeSchema = z
    .string()
    .trim()
    .min(1)
    .regex(SEMVER_RANGE_PATTERN, 'Expected a valid semantic version range.');

const EngineRangeSchema = DependencyRangeSchema;
const SdkRangeSchema = DependencyRangeSchema;

const PackageRelativePathSchema = z
    .string()
    .min(1)
    .max(512)
    .refine((value) => value === value.trim(), 'Package paths cannot have surrounding whitespace.')
    .refine((value) => !value.includes('\0'), 'Package paths cannot contain null bytes.')
    .refine((value) => !value.includes('\\'), 'Package paths must use forward slashes.')
    .refine(
        (value) => !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value),
        'Package paths must be relative to the package root.',
    )
    .refine((value) => !URI_SCHEME_PATTERN.test(value), 'Package paths cannot be URIs or drive-relative paths.')
    .refine(
        (value) => !value.split('/').includes('..'),
        'Package paths cannot contain parent-directory traversal.',
    );

const PackageModuleSchema = z.object({
    entrypoint: PackageRelativePathSchema.refine(
        (value) => value.endsWith('.cjs'),
        'Package module entrypoint must be a prebuilt CommonJS .cjs bundle.',
    ),
    format: z.literal('commonjs'),
    sdkRange: SdkRangeSchema,
}).strict();

const PackageDependencyRangesSchema = z.record(
    PackageNameSchema,
    DependencyRangeSchema,
);

export const PackageTransportSchema = z.object({
    name: PackageNameSchema,
    version: PackageVersionSchema,
    main: z.literal('./dist/main.cjs', {
        error: 'Package main must be the root CommonJS entrypoint ./dist/main.cjs.',
    }),
    type: z.enum(['commonjs', 'module']).optional(),
    types: z.string().optional(),
    exports: z.unknown().optional(),
    dependencies: PackageDependencyRangesSchema.optional(),
    peerDependencies: PackageDependencyRangesSchema.optional(),
}).loose().superRefine((transport, context) => {
    if (transport.type === 'module') {
        context.addIssue({
            code: 'custom',
            path: ['type'],
            message: 'Sprout package transport must be CommonJS.',
        });
    }
    if (Object.prototype.hasOwnProperty.call(transport, 'sprout')) {
        context.addIssue({
            code: 'custom',
            path: ['sprout'],
            message: 'Package transport must not declare legacy top-level "sprout" metadata.',
        });
    }
});

export type PackageTransport = z.infer<typeof PackageTransportSchema>;

export type PackageTransportStaticMetadata = Readonly<{
    name: string;
    version: string;
    sdkRange: string;
    dependencies: readonly Readonly<{
        name: string;
        range: string;
    }>[];
}>;

export const PackageManifestSchema = z
    .object({
        name: PackageNameSchema,
        version: PackageVersionSchema,
        engineRange: EngineRangeSchema,
        workflows: PackageRelativePathSchema.optional(),
        contracts: PackageRelativePathSchema.optional(),
        integrations: PackageRelativePathSchema.optional(),
        module: PackageModuleSchema.optional(),
        dependencies: z.array(PackageNameSchema),
        dependencyRanges: z.record(PackageNameSchema, DependencyRangeSchema).optional(),
    })
    .strict()
    .superRefine((manifest, context) => {
        addDuplicateIssues(manifest.dependencies, 'dependencies', context);
        if (manifest.dependencyRanges === undefined) return;
        const dependencyNames = new Set(manifest.dependencies);
        for (const dependencyName of Object.keys(manifest.dependencyRanges)) {
            if (dependencyNames.has(dependencyName)) continue;
            context.addIssue({
                code: 'custom',
                path: ['dependencyRanges', dependencyName],
                message: 'Dependency ranges can be declared only for package dependencies.',
            });
        }
    });

export type PackageManifest = z.infer<typeof PackageManifestSchema>;

export function parsePackageManifest(value: unknown): PackageManifest {
    return PackageManifestSchema.parse(value);
}

export function parsePackageTransport(value: unknown): PackageTransport {
    return PackageTransportSchema.parse(value);
}

export function parsePackageStaticMetadataFromTransport(
    value: unknown,
): PackageTransportStaticMetadata {
    const transport = parsePackageTransport(value);
    const sdkRange = transport.peerDependencies?.['@sprout/sdk'];
    if (sdkRange === undefined) {
        throw new TypeError(
            'Package transport must declare peerDependencies["@sprout/sdk"].',
        );
    }
    const dependencies = Object.entries(transport.dependencies ?? {})
        .filter(([name]) => name.startsWith('@sprout/'))
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([name, range]) => Object.freeze({name, range}));
    return Object.freeze({
        name: transport.name,
        version: transport.version,
        sdkRange,
        dependencies: Object.freeze(dependencies),
    });
}

function addDuplicateIssues(
    values: readonly string[],
    field: 'dependencies',
    context: z.RefinementCtx,
): void {
    const firstIndexes = new Map<string, number>();

    values.forEach((value, index) => {
        const firstIndex = firstIndexes.get(value);
        if (firstIndex === undefined) {
            firstIndexes.set(value, index);
            return;
        }

        context.addIssue({
            code: 'custom',
            path: [field, index],
            message: `Duplicate ${field} entry; it was first declared at index ${firstIndex}.`,
        });
    });
}

function compareStrings(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

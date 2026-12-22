import {z} from 'zod';

export const SemverCorePattern = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
export const SemverPrereleaseIdentifierPattern = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
export const SemverPrereleasePattern = `(?:${SemverPrereleaseIdentifierPattern})(?:\\.${SemverPrereleaseIdentifierPattern})*`;
export const SemverBuildPattern = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
export const SemverVersionPattern = `${SemverCorePattern}(?:-${SemverPrereleasePattern})?(?:\\+${SemverBuildPattern})?`;

export const VersionStringSchema = z.string().regex(new RegExp(`^${SemverVersionPattern}$`, 'u'));

export const SDK_PACKAGE_NAME = '@sprout/sdk' as const;
export const SDK_PACKAGE_VERSION = '1.0.0' as const;
export const SDK_PUBLIC_API_VERSION = '3.0.0' as const;
export const SDK_MINIMUM_CORE_VERSION = '1.0.0' as const;

export const SdkVersionMetadataSchema = z
    .object({
        packageName: z.literal(SDK_PACKAGE_NAME),
        packageVersion: VersionStringSchema,
        publicApiVersion: VersionStringSchema,
        minimumCoreVersion: VersionStringSchema,
    })
    .strict();

export type SdkVersionMetadata = z.infer<typeof SdkVersionMetadataSchema>;

export const SDK_VERSION_METADATA: Readonly<SdkVersionMetadata> = SdkVersionMetadataSchema.parse({
    packageName: SDK_PACKAGE_NAME,
    packageVersion: SDK_PACKAGE_VERSION,
    publicApiVersion: SDK_PUBLIC_API_VERSION,
    minimumCoreVersion: SDK_MINIMUM_CORE_VERSION,
});

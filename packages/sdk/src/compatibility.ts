import {z} from 'zod';
import {SDK_VERSION_METADATA} from './version';
import {VersionRangeSchema, satisfiesVersionRange} from './version-range';

export const SdkCompatibilityRequirementSchema = z
    .object({
        publicApiVersion: VersionRangeSchema,
    })
    .strict();

export type SdkCompatibilityRequirement = z.infer<typeof SdkCompatibilityRequirementSchema>;

export function isSdkApiCompatible(requirement: SdkCompatibilityRequirement): boolean {
    const parsed = SdkCompatibilityRequirementSchema.parse(requirement);

    return satisfiesVersionRange(SDK_VERSION_METADATA.publicApiVersion, parsed.publicApiVersion);
}

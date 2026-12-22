import {z} from 'zod';
import type {PackageRuntimeBinding} from './package-module-loader';

const Sha256ArtifactDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const PackageRuntimeBindingSchema = z.object({
    packageName: z.string().trim().min(1).max(256),
    packageVersion: z.string().trim().min(1).max(128),
    artifactDigest: Sha256ArtifactDigestSchema,
    kind: z.enum([
        'contract',
        'entity',
        'relation',
        'validator',
        'integration',
        'tool',
        'webhook',
        'trigger',
    ]),
    id: z.string().trim().min(1).max(256),
    descriptorDigest: Sha256ArtifactDigestSchema,
    handlerDigest: Sha256ArtifactDigestSchema,
}).strict();

export function parsePackageRuntimeBinding(
    value: unknown,
): PackageRuntimeBinding {
    return PackageRuntimeBindingSchema.parse(value) as PackageRuntimeBinding;
}

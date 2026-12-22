import {z} from 'zod';
import {Sha256DigestSchema, stableJson, stableSha256} from '../engine/common';
import {
    WorkflowRuntimePolicyReductionSchema,
    type WorkflowRuntimePolicyReduction,
} from '../engine/runtime-policy';

const ExactSemverPattern =
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const NpmPackageNamePattern =
    /^(?:@[a-z0-9](?:[a-z0-9._~-]*[a-z0-9._~-])?\/)?[a-z0-9](?:[a-z0-9._~-]*[a-z0-9._~-])?$/u;
const Sha256DigestPattern = /^sha256:[a-f0-9]{64}$/u;

export const WorkflowCatalogContentDigestSchema = z
    .string()
    .regex(Sha256DigestPattern, 'Expected an exact lowercase SHA-256 content digest');

export const ExactNpmVersionSchema = z
    .string()
    .max(256)
    .regex(ExactSemverPattern, 'Expected an exact SemVer version without a range or tag');

export const NpmPackageNameSchema = z
    .string()
    .min(1)
    .max(214)
    .regex(NpmPackageNamePattern, 'Expected a canonical npm package name');

export const WorkflowCatalogPackagePolicyIdentitySchema = z.object({
    packageName: NpmPackageNameSchema,
    packageVersion: ExactNpmVersionSchema,
    contentDigest: WorkflowCatalogContentDigestSchema,
}).strict();

export const WorkflowCatalogPackageRuntimePolicyBindingSchema =
    WorkflowCatalogPackagePolicyIdentitySchema.extend({
        runtimePolicy: WorkflowRuntimePolicyReductionSchema,
    }).strict();

export const WorkflowCatalogPackageRuntimePolicyBindingListSchema = z.array(
    WorkflowCatalogPackageRuntimePolicyBindingSchema,
).max(1_024).superRefine((bindings, context) => {
    const keys = new Set<string>();
    for (const [index, binding] of bindings.entries()) {
        const key = workflowCatalogPackagePolicyKey(binding);
        if (keys.has(key)) {
            context.addIssue({
                code: 'custom',
                path: [index],
                message: 'Duplicate workflow catalog package runtime-policy binding',
            });
        }
        keys.add(key);
    }
}).transform((bindings) => [...bindings].sort((left, right) =>
    workflowCatalogPackagePolicyKey(left).localeCompare(
        workflowCatalogPackagePolicyKey(right),
    )
));

export const WorkflowCatalogPackagePolicySnapshotSchema = z.object({
    packageRuntimePolicy: WorkflowRuntimePolicyReductionSchema,
    packagePolicyDigest: Sha256DigestSchema,
}).strict().superRefine((snapshot, context) => {
    if (snapshot.packagePolicyDigest !== stableSha256(snapshot.packageRuntimePolicy)) {
        context.addIssue({
            code: 'custom',
            path: ['packagePolicyDigest'],
            message: 'must match the canonical package runtime policy',
        });
    }
});

export type WorkflowCatalogPackagePolicyIdentity = z.infer<
    typeof WorkflowCatalogPackagePolicyIdentitySchema
>;
export type WorkflowCatalogPackageRuntimePolicyBinding = z.output<
    typeof WorkflowCatalogPackageRuntimePolicyBindingSchema
>;
export type WorkflowCatalogPackagePolicySnapshot = z.infer<
    typeof WorkflowCatalogPackagePolicySnapshotSchema
>;

export function workflowCatalogPackagePolicyKey(
    input: WorkflowCatalogPackagePolicyIdentity,
): string {
    return stableJson(WorkflowCatalogPackagePolicyIdentitySchema.parse({
        packageName: input.packageName,
        packageVersion: input.packageVersion,
        contentDigest: input.contentDigest,
    }));
}

export function createWorkflowCatalogPackagePolicySnapshot(
    runtimePolicy: WorkflowRuntimePolicyReduction = {},
): WorkflowCatalogPackagePolicySnapshot {
    const parsed = WorkflowRuntimePolicyReductionSchema.parse(runtimePolicy);
    return WorkflowCatalogPackagePolicySnapshotSchema.parse({
        packageRuntimePolicy: parsed,
        packagePolicyDigest: stableSha256(parsed),
    });
}

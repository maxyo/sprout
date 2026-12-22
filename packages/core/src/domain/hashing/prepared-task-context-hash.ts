import type {HashValue} from '../../contracts/core-values';
import {
    PreparedTaskContextJsonSchemaIdentity,
} from '../schema-generation/classification-contract-schemas';
import {
    PreparedTaskContextSchema,
    type PreparedTaskContext,
} from '../../contracts/prepared-task-context';
import {
    type ProjectExecutionProfile,
} from '../../contracts/project-execution-profile';
import {canonicalizeRfc8785, sha256Rfc8785} from './rfc8785';

type SemanticEntry<TSource> = {
    readonly source: TSource;
    readonly projected: unknown;
    readonly semanticKey: string;
};

const OBSERVATION_ONLY_SOURCE_FIELDS = new Set([
    'sampledAt',
    'receivedAt',
]);

export function calculateCanonicalPreparedTaskContextHash(
    context: unknown,
): HashValue {
    const normalized = PreparedTaskContextSchema.parse(context);
    return {
        algorithm: 'sha256',
        canonicalization: 'rfc8785',
        digest: sha256Rfc8785(projectPreparedTaskContext(normalized)),
        valueType: 'object',
        normalization: 'contract_normalized',
        effectiveSchemaId:
            PreparedTaskContextJsonSchemaIdentity.effectiveSchemaId,
    };
}

function projectPreparedTaskContext(
    context: PreparedTaskContext,
): Readonly<Record<string, unknown>> {
    const evidenceEntries = semanticEntries(
        context.evidences,
        ({source, summary}) => ({
            source: withoutObservationOnlySourceFields(source),
            summary,
        }),
    );
    const evidenceOrdinals = ordinalMap(
        evidenceEntries,
        ({id}) => id,
    );
    const sourceEntries = semanticEntries(
        context.sources,
        ({role, reference, origin, required, status, evidenceIds, summary, limitation}) => ({
            role,
            reference: withoutTaskReferenceId(reference),
            origin,
            required,
            status,
            evidenceOrdinals: referencedOrdinals(
                evidenceIds,
                evidenceOrdinals,
                'evidence',
            ),
            summary,
            limitation,
        }),
    );
    const sourceOrdinals = ordinalMap(sourceEntries, ({id}) => id);
    const resolverEntries = semanticEntries(
        context.resolvers,
        ({kind, required, status, discoveredSourceIds, limitation}) => ({
            kind,
            required,
            status,
            discoveredSourceOrdinals: referencedOrdinals(
                discoveredSourceIds,
                sourceOrdinals,
                'source',
            ),
            limitation,
        }),
    );
    const resolverOrdinals = ordinalMap(resolverEntries, ({id}) => id);

    return {
        taskKey: context.taskKey,
        taskSnapshotHash: context.taskSnapshotHash,
        primaryTarget: context.primaryTarget,
        mutationRepository: context.mutationRepository,
        taskSourceGuard: context.taskSourceGuard === null
            ? null
            : projectTaskSourceGuard(context.taskSourceGuard),
        collectionPolicy: context.collectionPolicy,
        resolvers: resolverEntries.map(({projected}) => projected),
        sources: sourceEntries.map(({projected}) => projected),
        facts: semanticValues(
            context.facts,
            ({statement, evidenceIds, repositoryScopes}) => ({
                statement,
                evidenceOrdinals: referencedOrdinals(
                    evidenceIds,
                    evidenceOrdinals,
                    'evidence',
                ),
                repositoryScopes: sortedValues(repositoryScopes),
            }),
        ),
        contradictions: semanticValues(
            context.contradictions,
            ({summary, evidenceIds, blocking}) => ({
                summary,
                evidenceOrdinals: referencedOrdinals(
                    evidenceIds,
                    evidenceOrdinals,
                    'evidence',
                ),
                blocking,
            }),
        ),
        evidences: evidenceEntries.map(({projected}) => projected),
        projectProfiles: semanticValues(
            context.projectProfiles,
            projectExecutionProfile,
        ),
        coverage: {
            complete: context.coverage.complete,
            requiredSourceOrdinals: referencedOrdinals(
                context.coverage.requiredSourceIds,
                sourceOrdinals,
                'source',
            ),
            missingSourceOrdinals: referencedOrdinals(
                context.coverage.missingSourceIds,
                sourceOrdinals,
                'source',
            ),
            optionalOmittedSourceOrdinals: referencedOrdinals(
                context.coverage.optionalOmittedSourceIds,
                sourceOrdinals,
                'source',
            ),
            missingResolverOrdinals: referencedOrdinals(
                context.coverage.missingResolverIds,
                resolverOrdinals,
                'resolver',
            ),
        },
    };
}

function projectTaskSourceGuard(
    guard: NonNullable<PreparedTaskContext['taskSourceGuard']>,
): Readonly<Record<string, unknown>> {
    return {
        taskKey: guard.taskKey,
        taskSnapshotHash: guard.taskSnapshotHash,
        sourceReference: withoutTaskReferenceId(guard.sourceReference),
        expectedVersion: guard.expectedVersion,
        sourceSnapshotHash: guard.sourceSnapshotHash,
    };
}

function projectExecutionProfile(
    profile: ProjectExecutionProfile,
): Readonly<Record<string, unknown>> {
    const evidenceEntries = semanticEntries(
        profile.evidences,
        ({source, summary}) => ({
            source: withoutObservationOnlySourceFields(source),
            summary,
        }),
    );
    const evidenceOrdinals = ordinalMap(evidenceEntries, ({id}) => id);
    const toolchainEntries = semanticEntries(
        profile.toolchains,
        ({kind, version, capabilities, evidenceIds}) => ({
            kind,
            version,
            capabilities: sortedValues(capabilities),
            evidenceOrdinals: referencedOrdinals(
                evidenceIds,
                evidenceOrdinals,
                'project evidence',
            ),
        }),
    );
    const toolchainOrdinals = ordinalMap(toolchainEntries, ({id}) => id);

    return {
        repository: profile.repository,
        revision: profile.revision,
        projectKind: profile.projectKind,
        languageFamilies: sortedValues(profile.languageFamilies),
        languages: sortedValues(profile.languages),
        workspace: {
            kind: profile.workspace.kind,
            rootPaths: sortedValues(profile.workspace.rootPaths),
            buildTargets: semanticValues(
                profile.workspace.buildTargets,
                ({id, kind, path, toolchainIds}) => ({
                    id,
                    kind,
                    path,
                    toolchainOrdinals: referencedOrdinals(
                        toolchainIds,
                        toolchainOrdinals,
                        'toolchain',
                    ),
                }),
            ),
        },
        targetPlatforms: semanticValues(
            profile.targetPlatforms,
            ({
                architecture,
                abi,
                operatingSystem,
                endianness,
                wordSizeBits,
                hardwareCapabilityIds,
            }) => ({
                architecture,
                abi,
                operatingSystem,
                endianness,
                wordSizeBits,
                hardwareCapabilityIds: sortedValues(hardwareCapabilityIds),
            }),
        ),
        toolchains: toolchainEntries.map(({projected}) => projected),
        semanticNavigation: semanticValues(
            profile.semanticNavigation,
            ({mode, languageFamilies, capabilityId, toolchainId}) => ({
                mode,
                languageFamilies: sortedValues(languageFamilies),
                capabilityId,
                toolchainOrdinal: toolchainId === null
                    ? null
                    : requiredOrdinal(
                        toolchainOrdinals,
                        toolchainId,
                        'toolchain',
                    ),
            }),
        ),
        testLevels: sortedValues(profile.testLevels),
        artifactMediaTypes: sortedValues(profile.artifactMediaTypes),
        requiresHardware: profile.requiresHardware,
        constraints: {
            network: profile.constraints.network,
            offlineRequired: profile.constraints.offlineRequired,
            allowedEndpointClasses:
                sortedValues(profile.constraints.allowedEndpointClasses),
            licenseRequirementIds:
                sortedValues(profile.constraints.licenseRequirementIds),
            requiredCapabilityIds:
                sortedValues(profile.constraints.requiredCapabilityIds),
            requiredResourceIds:
                sortedValues(profile.constraints.requiredResourceIds),
            proseLimitations:
                sortedValues(profile.constraints.proseLimitations),
        },
        evidences: evidenceEntries.map(({projected}) => projected),
        capabilitySetHash: profile.capabilitySetHash,
        profileHash: profile.profileHash,
    };
}

function withoutTaskReferenceId<
    TReference extends PreparedTaskContext['sources'][number]['reference'],
>(reference: TReference): Omit<TReference, 'id'> {
    const {id: _id, ...semanticReference} = reference;
    void _id;
    return semanticReference;
}

function withoutObservationOnlySourceFields(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((entry) => withoutObservationOnlySourceFields(entry));
    }
    if (!isRecord(value)) return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key]) => !OBSERVATION_ONLY_SOURCE_FIELDS.has(key))
            .map(([key, entry]) => [
                key,
                withoutObservationOnlySourceFields(entry),
            ]),
    );
}

function semanticEntries<TSource>(
    values: readonly TSource[],
    project: (value: TSource) => unknown,
): Array<SemanticEntry<TSource>> {
    const entries = values.map((source) => {
        const projected = project(source);
        return {
            source,
            projected,
            semanticKey: canonicalizeRfc8785(projected),
        };
    }).sort((left, right) => compareCanonicalBytes(
        left.semanticKey,
        right.semanticKey,
    ));
    for (let index = 1; index < entries.length; index += 1) {
        if (entries[index - 1]?.semanticKey === entries[index]?.semanticKey) {
            throw new TypeError(
                'Prepared task context contains duplicate semantic items.',
            );
        }
    }
    return entries;
}

function semanticValues<TSource>(
    values: readonly TSource[],
    project: (value: TSource) => unknown,
): unknown[] {
    return semanticEntries(values, project).map(({projected}) => projected);
}

function sortedValues<TValue>(values: readonly TValue[]): TValue[] {
    return [...values].sort((left, right) => compareCanonicalBytes(
        canonicalizeRfc8785(left),
        canonicalizeRfc8785(right),
    ));
}

function ordinalMap<TSource>(
    entries: readonly SemanticEntry<TSource>[],
    id: (source: TSource) => string,
): ReadonlyMap<string, number> {
    const keys = [...new Set(entries.map(({semanticKey}) => semanticKey))];
    const ordinalsBySemanticKey = new Map(
        keys.map((semanticKey, ordinal) => [semanticKey, ordinal]),
    );
    return new Map(entries.map((entry) => [
        id(entry.source),
        requiredOrdinal(
            ordinalsBySemanticKey,
            entry.semanticKey,
            'semantic item',
        ),
    ]));
}

function referencedOrdinals(
    ids: readonly string[],
    ordinals: ReadonlyMap<string, number>,
    kind: string,
): number[] {
    return ids.map((id) => requiredOrdinal(ordinals, id, kind))
        .sort((left, right) => left - right);
}

function requiredOrdinal(
    ordinals: ReadonlyMap<string, number>,
    id: string,
    kind: string,
): number {
    const ordinal = ordinals.get(id);
    if (ordinal !== undefined) return ordinal;
    throw new TypeError(`Prepared task context references unknown ${kind} "${id}".`);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareCanonicalBytes(left: string, right: string): number {
    return Buffer.compare(
        Buffer.from(left, 'utf8'),
        Buffer.from(right, 'utf8'),
    );
}

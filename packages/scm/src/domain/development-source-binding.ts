import type {HashValue} from '@sprout/core/contracts';
import {sha256Rfc8785} from '@sprout/core/domain';

export type DevelopmentSourceObservation = Readonly<{
    repositoryExternalId: string;
    repositoryPath: string;
    targetBranch: string;
    baseSha: string;
}>;

export function calculateDevelopmentSourceSnapshotHash<
    Observation extends DevelopmentSourceObservation,
>(
    observation: Observation,
): HashValue {
    const sourceSnapshot = {
        provider: 'gitlab',
        repositoryExternalId: observation.repositoryExternalId,
        repositoryPath: observation.repositoryPath,
        targetBranch: observation.targetBranch,
        baseSha: observation.baseSha,
    } as const;
    return {
        algorithm: 'sha256',
        canonicalization: 'rfc8785',
        digest: sha256Rfc8785(sourceSnapshot),
        valueType: 'object',
        normalization: 'raw_json',
        effectiveSchemaId: null,
    };
}

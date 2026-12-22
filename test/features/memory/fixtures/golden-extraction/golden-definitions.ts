import type {SproutEntity, SproutRelation, SproutSchema} from '@sprout/sdk';
import {
    CORE_ENTITIES,
    CORE_RELATIONS,
} from '../../../../../packages/core/src/entities/core-entities';
import {
    CORE_PACKAGE_CONTRACT_SCHEMAS,
} from '../../../../../packages/core/src/domain/core-package-contracts';
import {
    compileMemoryCandidateContract,
    type CompiledMemoryCandidateContract,
} from '../../../../../src/features/memory/memory-candidate-compiler';
import {
    MEMORY_CANDIDATE_CONTRACT_VERSION,
} from '../../../../../src/features/memory/memory-candidate';
import type {
    MemoryGraphDefinitions,
} from '../../../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../../../src/features/memory/memory-graph-schema';
import {
    MEMORY_CURATOR_VERSION,
    MEMORY_FORMATION_MAX_CANDIDATES,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
} from '../../../../../src/features/memory/formation/memory-formation.contracts';
import {
    compileMemoryFormationWireContract,
    MEMORY_FORMATION_WIRE_CONTRACT_VERSION,
    type CompiledMemoryFormationWireContract,
} from '../../../../../src/features/memory/formation/memory-formation-wire-contract';
import {stableSha256} from '../../../../../src/features/workflows/engine/common';
import {
    GOLDEN_RECORDING_FORMAT_VERSION,
    GOLDEN_RECORDING_OUTPUT_KIND,
    type GoldenRecordingMetadata,
} from './recordings';

/**
 * The entity vocabulary the golden set is labelled against.
 *
 * Deliberately narrower than the runtime registry. The curator recompiles the
 * candidate contract on every `curate()` call, and compiling the full core
 * vocabulary costs about a quarter of a second — 120 cases would turn a
 * few-second offline suite into a half-minute one. The kinds below are exactly
 * the ones the corpus labels, they are the real shipped descriptors rather than
 * test doubles, and the digest the fake job carries is computed from this same
 * set, so the curator's definition-drift guard still runs for real.
 */
export const GOLDEN_ENTITY_NAMES: readonly string[] = Object.freeze([
    'Note',
    'Person',
    'Project',
    'Preference',
    'Decision',
]);

export const GOLDEN_RELATION_NAMES: readonly string[] = Object.freeze([
    'relatesTo',
    'worksOn',
    'appliesTo',
    'mentions',
]);

const PACKAGE_NAME = '@sprout/core';

function resolveContract(contractId: string): SproutSchema | undefined {
    return CORE_PACKAGE_CONTRACT_SCHEMAS[contractId] as SproutSchema | undefined;
}

let cachedDefinitions: MemoryGraphDefinitions | null = null;
let cachedContract: CompiledMemoryCandidateContract | null = null;
let cachedWireContract: CompiledMemoryFormationWireContract | null = null;

export function goldenMemoryDefinitions(): MemoryGraphDefinitions {
    if (cachedDefinitions !== null) return cachedDefinitions;
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of CORE_ENTITIES as readonly SproutEntity[]) {
        if (!GOLDEN_ENTITY_NAMES.includes(descriptor.name)) continue;
        entities.set(
            descriptor.name,
            buildEntityDefinition(PACKAGE_NAME, descriptor, resolveContract),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of CORE_RELATIONS as readonly SproutRelation[]) {
        if (!GOLDEN_RELATION_NAMES.includes(descriptor.name)) continue;
        relations.set(
            descriptor.name,
            buildRelationDefinition(PACKAGE_NAME, descriptor, entities),
        );
    }
    cachedDefinitions = Object.freeze({
        activationDigest: 'golden-extraction',
        entities,
        relations,
    });
    return cachedDefinitions;
}

export function goldenCandidateContract(): CompiledMemoryCandidateContract {
    cachedContract ??= compileMemoryCandidateContract(goldenMemoryDefinitions(), {
        maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
        maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
        sourceReferences: true,
    });
    return cachedContract;
}

export function goldenMemoryDefinitionDigest(): string {
    return goldenCandidateContract().memoryDefinitionDigest;
}

export function goldenFormationWireContract(): CompiledMemoryFormationWireContract {
    cachedWireContract ??= compileMemoryFormationWireContract(goldenMemoryDefinitions(), {
        maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
        maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    });
    return cachedWireContract;
}

export function goldenFormationContractDigest(): string {
    const candidate = goldenCandidateContract();
    const wire = goldenFormationWireContract();
    return stableSha256({
        candidateContractVersion: MEMORY_CANDIDATE_CONTRACT_VERSION,
        candidateSchema: candidate.jsonSchema,
        entityCatalog: wire.entityCatalog,
        limits: {
            maxCandidates: MEMORY_FORMATION_MAX_CANDIDATES,
            maxSerializedCandidateBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
            maxWireOutputBytes: MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
        },
        responseContract: wire.responseContract,
        sourceReferences: true,
        wireContractVersion: MEMORY_FORMATION_WIRE_CONTRACT_VERSION,
        wireSchema: wire.jsonSchema,
    });
}

export function currentGoldenRecordingMetadata(input: Readonly<{
    origin: GoldenRecordingMetadata['origin'];
    provider: string;
    model: string;
}>): GoldenRecordingMetadata {
    return Object.freeze({
        origin: input.origin,
        formatVersion: GOLDEN_RECORDING_FORMAT_VERSION,
        outputKind: GOLDEN_RECORDING_OUTPUT_KIND,
        provider: input.provider,
        model: input.model,
        curatorVersion: MEMORY_CURATOR_VERSION,
        candidateContractVersion: MEMORY_CANDIDATE_CONTRACT_VERSION,
        wireContractVersion: MEMORY_FORMATION_WIRE_CONTRACT_VERSION,
        memoryDefinitionDigest: goldenMemoryDefinitionDigest(),
        contractDigest: goldenFormationContractDigest(),
    });
}

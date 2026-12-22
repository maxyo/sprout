import type {
    CompiledMemoryCandidateContract,
} from '../memory-candidate-compiler';
import type {
    MemoryCandidate,
    MemoryCandidateBatch,
    MemoryCandidateRelation,
} from '../memory-candidate';
import {MemoryCandidateBatchEnvelopeSchema} from '../memory-candidate';
import {isMemoryFormationContentSafe} from '../memory-privacy';
import {
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
} from './memory-formation.contracts';
import {parseMemoryFormationModelJson} from './memory-formation-model-output';
import {retainResolvedMemorySubjects} from '../memory-candidate-dependencies';
import type {MemoryEvidenceRegistry} from '../../../shared/contracts/memory-evidence';
import {resolveTrustedPersonLink} from './memory-person-identity';

export type FilteredMemoryCandidateBatch = Readonly<{
    batch: MemoryCandidateBatch;
    droppedCandidateCount: number;
}>;

export function parseCuratorOutput(output: string): unknown {
    return parseMemoryFormationModelJson(
        output,
        'curator',
        MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    );
}

export function parseCuratorWireOutput(output: string): unknown {
    return parseMemoryFormationModelJson(
        output,
        'curator',
        MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
    );
}

/**
 * The compact formation wire validates the fixed envelope but deliberately
 * leaves dynamic entity payloads as JSON strings. Check every decoded
 * candidate body against the canonical contract before best-effort relation
 * repair, so an invalid payload cannot be mistaken for a successful empty
 * extraction.
 */
export function assertMemoryCandidateBodiesMatchContract(
    contract: CompiledMemoryCandidateContract,
    input: unknown,
): void {
    const envelope = MemoryCandidateBatchEnvelopeSchema.parse(input);
    contract.parse({
        candidates: envelope.candidates.map((candidate) => ({
            ...candidate,
            relations: [],
        })),
    });
}

/**
 * Candidate payloads cross the dynamic contract before normalization and again
 * afterward. Relations are independently best-effort: a model may attach a
 * semantically plausible edge whose declared endpoints do not allow it, and
 * losing every valid fact in the batch for that edge would turn retries into a
 * deterministic failure loop. Invalid candidates are dropped whole; invalid
 * relations are repaired away. Secret-bearing candidates are also removed as
 * whole units so a redaction marker can never be mistaken for a real fact.
 */
export function normalizeAndFilterMemoryCandidates(
    contract: CompiledMemoryCandidateContract,
    input: unknown,
    secretValues: readonly string[],
    evidenceRegistry?: MemoryEvidenceRegistry,
    authorizedEvidenceRefs?: ReadonlySet<string>,
): FilteredMemoryCandidateBatch {
    const envelope = MemoryCandidateBatchEnvelopeSchema.parse(input);
    const repairedInput = repairCandidateContractViolations(contract, envelope);
    const validated = contract.parse(repairedInput.batch);
    const normalized = contract.parse(normalizeJson(validated));
    const retained = retainResolvedMemorySubjects(normalized.candidates.map((candidate) =>
        bindCurrentUserToCitedAuthor(candidate, evidenceRegistry),
    ).filter((candidate): candidate is MemoryCandidate => candidate !== null).filter(
        (candidate) => candidate.observation !== 'recalled' && isMemoryFormationContentSafe(
            candidate.entity,
            candidate,
            secretValues,
        )
            && referencesResolve(candidate, evidenceRegistry, authorizedEvidenceRefs),
    ));
    const retainedRefs = new Set(retained.map(({ref}) => ref));
    const repaired = retained.map((candidate): MemoryCandidate => ({
        ...candidate,
        relations: candidate.relations.filter(
            (relation) => targetRemainsAvailable(relation, retainedRefs),
        ),
    }));
    const batch = contract.parse({candidates: repaired});
    return Object.freeze({
        batch,
        droppedCandidateCount:
            repairedInput.droppedCandidateCount
            + normalized.candidates.length
            - retained.length,
    });
}

function bindCurrentUserToCitedAuthor(
    candidate: MemoryCandidate,
    registry: MemoryEvidenceRegistry | undefined,
): MemoryCandidate | null {
    if (candidate.subject?.kind !== 'refs'
        || !candidate.subject.refs.includes('current_user') || registry === undefined) return candidate;
    const cited = new Set(candidate.evidenceRefs ?? []);
    const authors = new Set(registry.entries.flatMap((entry) =>
        cited.has(entry.ref) && entry.kind === 'message' && entry.role === 'user'
            && entry.author !== undefined ? [entry.author.ref] : []));
    if (authors.size > 1) return null;
    const author = authors.values().next().value;
    if (author === undefined) return candidate;
    return {...candidate, subject: {kind: 'refs', refs: candidate.subject.refs.map((ref) =>
        ref === 'current_user' ? author : ref)}};
}

function referencesResolve(
    candidate: MemoryCandidate,
    registry: MemoryEvidenceRegistry | undefined,
    authorizedEvidenceRefs: ReadonlySet<string> | undefined,
): boolean {
    if (registry === undefined) return true;
    if (authorizedEvidenceRefs === undefined) return false;
    const evidence = new Map(registry.entries.map((entry) => [entry.ref, entry]));
    const evidenceRefs = candidate.evidenceRefs ?? [];
    if (
        evidenceRefs.length === 0
        || evidenceRefs.some((ref) => (
            !authorizedEvidenceRefs.has(ref) || !evidence.has(ref)
        ))
    ) return false;
    if (
        candidate.personLink !== undefined
        && resolveTrustedPersonLink(candidate, registry) === null
    ) return false;
    if (candidate.subject === undefined || candidate.subject.kind === 'team') return true;
    const citedUserSubjects = new Set(evidenceRefs.flatMap((ref) => {
        const entry = evidence.get(ref);
        return entry?.kind === 'message'
            && entry.role === 'user'
            && entry.author !== undefined
            ? [entry.author.ref]
            : [];
    }));
    return candidate.subject.refs.every((ref) => (
        typeof ref !== 'string'
        || (ref === 'current_user' && evidenceRefs.some((evidenceRef) => {
            const entry = evidence.get(evidenceRef);
            return entry?.kind === 'message' && entry.role === 'user';
        }))
        || citedUserSubjects.has(ref)
    ));
}

function repairCandidateContractViolations(
    contract: CompiledMemoryCandidateContract,
    input: MemoryCandidateBatch,
): FilteredMemoryCandidateBatch {
    const accepted: Array<Readonly<{
        candidate: MemoryCandidate;
        proposedRelations: readonly MemoryCandidateRelation[];
    }>> = [];
    for (const proposed of input.candidates) {
        try {
            const body = {...proposed, relations: []};
            const candidate = contract.parseCandidateShape?.(body)
                ?? contract.parse({candidates: [body]}).candidates[0];
            accepted.push({candidate, proposedRelations: proposed.relations});
        } catch {
        }
    }

    const candidates = retainResolvedMemorySubjects(accepted.map(({candidate}) => candidate));
    const retained = new Set(candidates.map(({ref}) => ref));
    const repaired = accepted.filter(({candidate}) => retained.has(candidate.ref))
        .map(({candidate, proposedRelations}, candidateIndex) => ({
        ...candidate,
        relations: proposedRelations.flatMap((relation): readonly MemoryCandidateRelation[] => {
            const trial = candidates.map((entry, index): MemoryCandidate => ({
                ...entry,
                relations: index === candidateIndex ? [relation] : [],
            }));
            try {
                const parsed = contract.parse({candidates: trial});
                return [parsed.candidates[candidateIndex].relations[0]];
            } catch {
                return [];
            }
        }),
    }));
    return Object.freeze({
        batch: {candidates: repaired},
        droppedCandidateCount: input.candidates.length - repaired.length,
    });
}

export function serializeMemoryCandidateBatch(batch: MemoryCandidateBatch): string {
    const serialized = JSON.stringify(batch);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > MEMORY_FORMATION_MAX_CANDIDATE_BYTES) {
        throw new Error(
            `Memory formation candidates exceed ${MEMORY_FORMATION_MAX_CANDIDATE_BYTES} bytes.`,
        );
    }
    return serialized;
}

function targetRemainsAvailable(
    relation: MemoryCandidateRelation,
    retainedRefs: ReadonlySet<string>,
): boolean {
    return !('candidateRef' in relation.target)
        || retainedRefs.has(relation.target.candidateRef);
}

function normalizeJson(value: unknown): unknown {
    if (typeof value === 'string') return value.normalize('NFC').trim();
    if (Array.isArray(value)) return value.map((entry) => normalizeJson(entry));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, normalizeJson(nested)]),
    );
}

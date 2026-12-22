import type {MemoryCandidate} from './memory-candidate';
import type {MemoryNodeRef} from './memory.contracts';

export function rebindMemoryCandidateTargets(
    candidates: readonly MemoryCandidate[],
    existing: ReadonlyMap<string, MemoryNodeRef>,
): readonly MemoryCandidate[] {
    return candidates.map((candidate) => ({
        ...candidate,
        ...(candidate.subject?.kind !== 'refs' ? {} : {subject: {
            kind: 'refs' as const, refs: candidate.subject.refs.map((ref) => typeof ref === 'string'
                || !('candidateRef' in ref) ? ref : existing.get(ref.candidateRef) ?? ref),
        }}),
        relations: candidate.relations.map((relation) => ({...relation,
            target: 'candidateRef' in relation.target
                ? existing.get(relation.target.candidateRef) ?? relation.target : relation.target})),
    }));
}

export function retainResolvedMemorySubjects(candidates: readonly MemoryCandidate[]): readonly MemoryCandidate[] {
    let retained = candidates;
    for (;;) {
        const refs = new Set(retained.map(({ref}) => ref));
        const next = retained.filter((candidate) => candidate.subject?.kind !== 'refs'
            || candidate.subject.refs.every((subject) => typeof subject === 'string'
                || !('candidateRef' in subject)
                || (subject.candidateRef !== candidate.ref && refs.has(subject.candidateRef))));
        if (next.length === retained.length) return next;
        retained = next;
    }
}

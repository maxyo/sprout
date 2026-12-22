import type {MemoryCandidate} from '../memory-candidate';
import {MemoryEntryIntentSchema, type MemoryEntryIntent} from '../memory.contracts';
import type {MemoryFormationJob} from './memory-formation.contracts';

export function memoryFormationCandidateIntent(
    candidate: MemoryCandidate,
    job: MemoryFormationJob,
): MemoryEntryIntent {
    const refs = new Set(candidate.evidenceRefs ?? []);
    const clocks = [
        ...(job.evidenceRegistry?.entries ?? []).flatMap((entry) =>
            refs.has(entry.ref) && entry.kind === 'message' && entry.observedAt !== undefined
                ? [entry.observedAt] : []),
        ...(job.sourceMaterial?.messages ?? []).flatMap((message) =>
            message.observedAt !== undefined && message.evidenceRefs.some((ref) => refs.has(ref))
                ? [message.observedAt] : []),
    ];
    return MemoryEntryIntentSchema.parse({
        observedAt: clocks.length === 0 ? job.createdAt.toISOString()
            : new Date(Math.max(...clocks.map((value) => Date.parse(value)))).toISOString(),
        ...(candidate.observation === 'current' ? {volatility: 'live'} : {}),
        ...(candidate.observation === 'historical' ? {volatility: 'stable'} : {}),
    });
}

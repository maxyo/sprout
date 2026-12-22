import {
    MemoryEvidenceRegistrySchema,
    type MemoryEvidenceRegistry,
    type MemoryEvidenceRegistryEntry,
} from '../../../shared/contracts/memory-evidence';
import {
    buildBoundedMemoryFormationSourceMaterial,
    type MemoryFormationSourceMaterial,
} from './memory-formation-material';
import {
    MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS,
    type MemoryFormationJob,
} from './memory-formation.contracts';

const MAX_MESSAGES_PER_TURN = 16;
const MAX_CONSOLIDATION_MESSAGES = 64;

export type MemoryFormationConsolidationMaterial = Readonly<{
    sourceJobIds: readonly string[];
    sourceMaterial: MemoryFormationSourceMaterial;
    evidenceRegistry: MemoryEvidenceRegistry;
}>;

type PreparedMessage = Readonly<{
    role: 'user' | 'assistant';
    content: string;
    truncated: boolean;
    evidence: MemoryEvidenceRegistryEntry;
    observedAt: string;
}>;

type PreparedTurn = Readonly<{
    jobId: string;
    messages: readonly PreparedMessage[];
}>;

type MessageEvidence = Extract<MemoryEvidenceRegistryEntry, {kind: 'message'}>;
type MessageAuthor = NonNullable<MessageEvidence['author']>;

export function buildMemoryFormationConsolidationMaterial(
    newestFirstJobs: readonly MemoryFormationJob[],
): MemoryFormationConsolidationMaterial | null {
    const selectedNewestFirst: PreparedTurn[] = [];
    let remainingMessages = MAX_CONSOLIDATION_MESSAGES;
    for (const job of newestFirstJobs.slice(0, MEMORY_FORMATION_CONSOLIDATION_MAX_TURNS)) {
        if (remainingMessages === 0) break;
        const prepared = prepareTurn(job, Math.min(MAX_MESSAGES_PER_TURN, remainingMessages));
        if (prepared === null) continue;
        selectedNewestFirst.push(prepared);
        remainingMessages -= prepared.messages.length;
    }
    if (selectedNewestFirst.length < 2) return null;

    const turns = selectedNewestFirst.reverse();
    const canonicalUsers = consolidateCanonicalUsers(turns);
    const evidenceByIdentity = new Map<string, Readonly<{
        entry: MemoryEvidenceRegistryEntry;
        ref: string;
    }>>();
    const authorRefs = new Map<string, string>();
    let messageRefIndex = 0;
    let runRefIndex = 0;
    const messages: Array<{
        role: 'user' | 'assistant';
        content: string;
        evidenceRefs: string[];
        truncated: boolean;
        turnIndex: number;
        observedAt: string;
    }> = [];

    turns.forEach((turn, turnOffset) => {
        for (const message of turn.messages) {
            const evidenceIdentity = evidenceEntryIdentity(message.evidence);
            let remapped = evidenceByIdentity.get(evidenceIdentity);
            if (remapped === undefined) {
                const ref = message.evidence.kind === 'message'
                    ? `source:m${String(++messageRefIndex)}`
                    : `source:r${String(++runRefIndex)}`;
                const authorRef = message.evidence.kind === 'message'
                    && message.evidence.author !== undefined
                    ? remapAuthorRef(message.evidence, authorRefs)
                    : undefined;
                remapped = {
                    ref,
                    entry: remapEvidenceEntry(
                        message.evidence,
                        ref,
                        authorRef,
                        canonicalUsers,
                    ),
                };
                evidenceByIdentity.set(evidenceIdentity, remapped);
            }
            messages.push({
                role: message.role,
                content: message.content,
                evidenceRefs: [remapped.ref],
                truncated: message.truncated,
                turnIndex: turnOffset + 1,
                observedAt: message.observedAt,
            });
        }
    });

    const sourceMaterial = buildBoundedMemoryFormationSourceMaterial(messages);
    if (sourceMaterial === null) return null;
    const evidenceRegistry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [...evidenceByIdentity.values()].map(({entry}) => entry),
    });
    return Object.freeze({
        sourceJobIds: Object.freeze(turns.map(({jobId}) => jobId)),
        sourceMaterial,
        evidenceRegistry,
    });
}

function prepareTurn(job: MemoryFormationJob, limit: number): PreparedTurn | null {
    if (job.sourceMaterial === null || job.evidenceRegistry === undefined) return null;
    const registry = new Map(job.evidenceRegistry.entries.map((entry) => [entry.ref, entry]));
    const messages = job.sourceMaterial.messages
        .flatMap((message): PreparedMessage[] => {
            const evidence = selectPrimaryEvidence(message.role, message.evidenceRefs, registry);
            return evidence === null ? [] : [{
                role: message.role,
                content: message.content,
                truncated: message.truncated,
                evidence,
                observedAt: evidence.kind === 'message' && evidence.observedAt !== undefined
                    ? evidence.observedAt : message.observedAt ?? job.createdAt.toISOString(),
            }];
        })
        .slice(-limit);
    return messages.length === 0 ? null : {jobId: job.id, messages};
}

function selectPrimaryEvidence(
    role: 'user' | 'assistant',
    refs: readonly string[],
    registry: ReadonlyMap<string, MemoryEvidenceRegistryEntry>,
): MemoryEvidenceRegistryEntry | null {
    const entries = refs.flatMap((ref) => {
        const entry = registry.get(ref);
        return entry === undefined ? [] : [entry];
    });
    return entries.find((entry) => entry.kind === 'message' && entry.role === role)
        ?? entries.find((entry) => entry.kind === 'agent_run')
        ?? null;
}

function evidenceEntryIdentity(entry: MemoryEvidenceRegistryEntry): string {
    return entry.kind === 'message'
        ? `message\u0000${entry.sourceType}\u0000${entry.sessionId}\u0000${entry.messageId}`
        : `run\u0000${entry.runId}`;
}

function remapAuthorRef(
    entry: MessageEvidence,
    authorRefs: Map<string, string>,
): string {
    const author = entry.author;
    if (author === undefined) throw new Error('Cannot remap an absent evidence author.');
    const identity = `${author.platform}\u0000${author.externalId}`;
    const existing = authorRefs.get(identity);
    if (existing !== undefined) return existing;
    const ref = `subject:a${String(authorRefs.size + 1)}`;
    authorRefs.set(identity, ref);
    return ref;
}

function remapEvidenceEntry(
    entry: MemoryEvidenceRegistryEntry,
    ref: string,
    authorRef: string | undefined,
    canonicalUsers: ReadonlyMap<string, string>,
): MemoryEvidenceRegistryEntry {
    if (entry.kind === 'agent_run') return {...entry, ref};
    const author = entry.author;
    return {
        ...entry,
        ref,
        ...(author === undefined || authorRef === undefined
            ? {author: undefined}
            : {
                author: {
                    ...author,
                    ref: authorRef,
                    ...(author.canonicalUserId !== undefined
                        ? {}
                        : canonicalAuthorPatch(author, canonicalUsers)),
                },
            }),
    };
}

function consolidateCanonicalUsers(turns: readonly PreparedTurn[]): ReadonlyMap<string, string> {
    const canonicalUsers = new Map<string, string>();
    for (const turn of turns) {
        for (const message of turn.messages) {
            const author = message.evidence.kind === 'message'
                ? message.evidence.author
                : undefined;
            if (author?.canonicalUserId === undefined) continue;
            const identity = authorIdentity(author);
            const existing = canonicalUsers.get(identity);
            if (existing !== undefined && existing !== author.canonicalUserId) {
                throw new Error('Conflicting canonical user id in consolidation evidence.');
            }
            canonicalUsers.set(identity, author.canonicalUserId);
        }
    }
    return canonicalUsers;
}

function canonicalAuthorPatch(
    author: MessageAuthor,
    canonicalUsers: ReadonlyMap<string, string>,
): {canonicalUserId?: string} {
    const canonicalUserId = canonicalUsers.get(authorIdentity(author));
    return canonicalUserId === undefined ? {} : {canonicalUserId};
}

function authorIdentity(author: MessageAuthor): string {
    return `${author.platform}\u0000${author.externalId}`;
}

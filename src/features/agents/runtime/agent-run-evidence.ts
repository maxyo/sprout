import {createHash} from 'node:crypto';
import type {ConversationMessage} from '../contracts/agent.types';
import {
    EMPTY_MEMORY_EVIDENCE_REGISTRY,
    MemoryEvidenceRegistrySchema,
    MemoryPersonIdentityConfirmationDirectiveSchema,
    MemoryReviewConfirmationDirectiveSchema,
    MemoryReviewConfirmationEvidenceSchema,
    type MemoryEvidenceRegistry,
    type MemoryEvidenceRegistryEntry,
    type MemoryReviewConfirmationDirective,
    type MemoryReviewConfirmationEvidence,
} from '../../../shared/contracts/memory-evidence';

const MEMORY_REVIEW_CONFIRMATION_COMMAND =
    /^\/memory confirm (OperatingRule|Preference) (\S{1,256}) ([1-9][0-9]*)$/u;
const MEMORY_PERSON_IDENTITY_CONFIRMATION_COMMAND =
    /^\/memory identify (\S{2,320})$/u;
const MAX_CONVERSATION_MESSAGE_EVIDENCE = 64;

export function buildConversationEvidenceRegistry(
    messages: readonly ConversationMessage[],
): MemoryEvidenceRegistry {
    const sourced = messages
        .map((message, index) => ({message, index}))
        .filter(({message}) => message.source !== undefined)
        .slice(-MAX_CONVERSATION_MESSAGE_EVIDENCE);
    if (sourced.length === 0) return EMPTY_MEMORY_EVIDENCE_REGISTRY;
    const authorRefs = new Map<string, string>();
    const entries: MemoryEvidenceRegistryEntry[] = [];
    const messageKeys = new Set<string>();
    for (const {message, index} of sourced) {
        const source = message.source;
        if (source === undefined) continue;
        const messageKey = `${source.sourceType}\u0000${source.sessionId}\u0000${source.messageId}`;
        if (messageKeys.has(messageKey)) continue;
        messageKeys.add(messageKey);
        const identity = message.authorIdentity;
        const authorKey = identity === undefined
            ? null
            : `${identity.platform}\u0000${identity.externalId}`;
        let authorRef: string | undefined;
        if (authorKey !== null) {
            authorRef = authorRefs.get(authorKey);
            if (authorRef === undefined) {
                authorRef = `subject:a${String(authorRefs.size + 1)}`;
                authorRefs.set(authorKey, authorRef);
            }
        }
        const reviewConfirmation = index === messages.length - 1 && message.role === 'user'
            ? parseMemoryReviewConfirmationDirective(message.content)
            : null;
        const personIdentityConfirmation = index === messages.length - 1
            && message.role === 'user'
            ? parseMemoryPersonIdentityConfirmationDirective(message.content)
            : null;
        entries.push({
            kind: 'message',
            ref: `source:m${String(entries.length + 1)}`,
            sourceType: source.sourceType,
            sessionId: source.sessionId,
            messageId: source.messageId,
            sessionNumber: source.sessionNumber,
            messageNumber: source.messageNumber,
            role: message.role,
            ...(source.observedAt === undefined ? {} : {observedAt: source.observedAt}),
            ...(source.channelId === undefined ? {} : {channelId: source.channelId}),
            ...(source.threadId === undefined ? {} : {threadId: source.threadId}),
            contentDigest: sha256(message.content),
            ...(reviewConfirmation === null ? {} : {reviewConfirmation}),
            ...(personIdentityConfirmation === null ? {} : {personIdentityConfirmation}),
            ...(identity === undefined || authorRef === undefined ? {} : {
                author: {
                    ref: authorRef,
                    platform: identity.platform,
                    externalId: identity.externalId,
                    ...(identity.canonicalUserId === undefined
                        ? {}
                        : {canonicalUserId: identity.canonicalUserId}),
                    ...(identity.displayName === undefined
                        ? {}
                        : {displayName: identity.displayName}),
                    ...(identity.handle === undefined
                        ? {}
                        : {handle: identity.handle}),
                    ...(identity.email === undefined
                        ? {}
                        : {email: identity.email}),
                    ...(identity.canonicalUserId === undefined || identity.timezone === undefined
                        ? {}
                        : {timezone: identity.timezone}),
                },
            }),
        });
    }
    return MemoryEvidenceRegistrySchema.parse({version: 1, entries});
}

export function parseMemoryReviewConfirmationDirective(
    content: string,
): MemoryReviewConfirmationDirective | null {
    const match = MEMORY_REVIEW_CONFIRMATION_COMMAND.exec(content.normalize('NFKC').trim());
    if (match === null) return null;
    const parsed = MemoryReviewConfirmationDirectiveSchema.safeParse({
        entity: match[1],
        id: match[2],
        expectedVersion: Number(match[3]),
    });
    return parsed.success ? Object.freeze(parsed.data) : null;
}

export function parseMemoryPersonIdentityConfirmationDirective(
    content: string,
): Readonly<{identifier: string}> | null {
    const match = MEMORY_PERSON_IDENTITY_CONFIRMATION_COMMAND.exec(
        content.normalize('NFKC').trim(),
    );
    if (match === null) return null;
    const parsed = MemoryPersonIdentityConfirmationDirectiveSchema.safeParse({
        identifier: match[1],
    });
    return parsed.success ? Object.freeze(parsed.data) : null;
}

export function reviewConfirmationEvidence(
    registry: MemoryEvidenceRegistry | undefined,
): readonly MemoryReviewConfirmationEvidence[] {
    if (registry === undefined) return Object.freeze([]);
    const parsed = MemoryEvidenceRegistrySchema.parse(registry);
    return Object.freeze(parsed.entries.flatMap((entry) => {
        const confirmation = MemoryReviewConfirmationEvidenceSchema.safeParse(entry);
        return confirmation.success ? [Object.freeze(confirmation.data)] : [];
    }));
}

export function appendAgentRunEvidence(
    registry: MemoryEvidenceRegistry | undefined,
    run: Readonly<{
        runId: number;
        agentName: string;
        model: string;
        continuationId?: string;
    }>,
): MemoryEvidenceRegistry {
    const parsed = MemoryEvidenceRegistrySchema.parse(
        registry ?? EMPTY_MEMORY_EVIDENCE_REGISTRY,
    );
    const entries = parsed.entries.filter((entry) => entry.kind !== 'agent_run');
    return MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [
            ...entries,
            {
                kind: 'agent_run',
                ref: 'source:r1',
                runId: String(run.runId),
                agentName: run.agentName,
                model: run.model,
                ...(run.continuationId === undefined
                    ? {}
                    : {continuationId: run.continuationId}),
            },
        ],
    });
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

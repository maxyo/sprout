import type {MemoryCandidate} from '../memory-candidate';
import type {
    MemoryEvidenceRegistry,
    MemoryEvidenceRegistryEntry,
} from '../../../shared/contracts/memory-evidence';

type EvidenceAuthor = NonNullable<Extract<
    MemoryEvidenceRegistryEntry,
    {kind: 'message'}
>['author']>;

export type TrustedPersonLink = Readonly<{
    canonicalUserId: string;
    basis: 'exact_identifier' | 'explicit_confirmation';
}>;

export function resolveTrustedPersonLink(
    candidate: MemoryCandidate,
    registry: MemoryEvidenceRegistry,
): TrustedPersonLink | null {
    if (candidate.entity !== 'Person' || candidate.personLink === undefined) return null;
    const author = findAuthor(registry, candidate.personLink.subjectRef);
    if (author?.canonicalUserId === undefined) return null;
    if (!hasUserAuthoredEvidence(candidate, registry, candidate.personLink.subjectRef)) return null;
    const identifier = candidate.personLink.identifier;
    if (identifier === undefined) return null;
    const handlePlatforms = [author.platform];
    const requested = identifierTokens(identifier, handlePlatforms);
    if (!setsIntersect(
        requested,
        personPayloadIdentifierTokens(candidate.data, handlePlatforms),
    )) return null;
    if (
        candidate.personLink.basis === 'exact_identifier'
        && !setsIntersect(requested, authorIdentifierTokens(author))
    ) return null;
    if (
        candidate.personLink.basis === 'explicit_confirmation'
        && !hasExactIdentityConfirmation(
            candidate,
            registry,
            candidate.personLink.subjectRef,
            requested,
        )
    ) return null;
    return Object.freeze({
        canonicalUserId: author.canonicalUserId,
        basis: candidate.personLink.basis,
    });
}

export function personPayloadIdentifierTokens(
    payload: Readonly<Record<string, unknown>>,
    handlePlatforms: readonly string[] = [],
): ReadonlySet<string> {
    const tokens = new Set<string>();
    if (typeof payload.email === 'string') addEmail(tokens, payload.email);
    if (Array.isArray(payload.aliases)) {
        for (const alias of payload.aliases) {
            if (typeof alias !== 'string') continue;
            addDeclaredIdentifier(tokens, alias, handlePlatforms);
        }
    }
    return tokens;
}

export function evidenceHandlePlatforms(
    evidenceRefs: readonly string[] | undefined,
    registry: MemoryEvidenceRegistry,
): readonly string[] {
    const refs = new Set(evidenceRefs ?? []);
    const platforms = new Map<string, string>();
    for (const entry of registry.entries) {
        if (entry.kind !== 'message' || !refs.has(entry.ref)) continue;
        const normalized = normalize(entry.sourceType).toLocaleLowerCase('en-US');
        if (normalized.length > 0 && !platforms.has(normalized)) {
            platforms.set(normalized, entry.sourceType);
        }
    }
    return platforms.size === 1 ? Object.freeze([...platforms.values()]) : Object.freeze([]);
}

export function authorIdentifierTokens(author: Readonly<{
    platform: string;
    externalId: string;
    handle?: string;
    email?: string;
}>): ReadonlySet<string> {
    const tokens = new Set<string>();
    if (author.platform.toLowerCase() === 'email') addEmail(tokens, author.externalId);
    if (author.handle !== undefined) addHandle(tokens, author.handle, [author.platform]);
    if (author.email !== undefined) addEmail(tokens, author.email);
    return tokens;
}

export function exactPersonIdentifiersMatch(
    left: ReadonlySet<string>,
    right: ReadonlySet<string>,
): boolean {
    return setsIntersect(left, right);
}

function findAuthor(
    registry: MemoryEvidenceRegistry,
    subjectRef: string,
): EvidenceAuthor | null {
    let resolved: EvidenceAuthor | null = null;
    for (const entry of registry.entries) {
        if (entry.kind !== 'message' || entry.author?.ref !== subjectRef) continue;
        if (resolved === null) {
            resolved = entry.author;
            continue;
        }
        const current: EvidenceAuthor = resolved;
        resolved = {
            ...current,
            canonicalUserId: current.canonicalUserId ?? entry.author.canonicalUserId,
            displayName: current.displayName ?? entry.author.displayName,
            handle: current.handle ?? entry.author.handle,
            email: current.email ?? entry.author.email,
            timezone: current.timezone ?? entry.author.timezone,
        };
    }
    return resolved;
}

function hasUserAuthoredEvidence(
    candidate: MemoryCandidate,
    registry: MemoryEvidenceRegistry,
    subjectRef: string,
): boolean {
    const evidence = new Set(candidate.evidenceRefs ?? []);
    return registry.entries.some((entry) => (
        entry.kind === 'message'
        && evidence.has(entry.ref)
        && entry.role === 'user'
        && entry.author?.ref === subjectRef
    ));
}

function hasExactIdentityConfirmation(
    candidate: MemoryCandidate,
    registry: MemoryEvidenceRegistry,
    subjectRef: string,
    requested: ReadonlySet<string>,
): boolean {
    const evidence = new Set(candidate.evidenceRefs ?? []);
    return registry.entries.some((entry) => {
        if (
            entry.kind !== 'message'
            || !evidence.has(entry.ref)
            || entry.role !== 'user'
            || entry.author?.ref !== subjectRef
            || entry.personIdentityConfirmation === undefined
        ) return false;
        return setsIntersect(
            requested,
            identifierTokens(
                entry.personIdentityConfirmation.identifier,
                [entry.author.platform],
            ),
        );
    });
}

function identifierTokens(value: string, handlePlatforms: readonly string[]): ReadonlySet<string> {
    const tokens = new Set<string>();
    addDeclaredIdentifier(tokens, value, handlePlatforms);
    return tokens;
}

function addDeclaredIdentifier(
    tokens: Set<string>,
    value: string,
    handlePlatforms: readonly string[],
): void {
    const normalized = normalize(value);
    if (normalized.startsWith('@') && normalized.length > 1) {
        addHandle(tokens, normalized, handlePlatforms);
    }
    if (looksLikeEmail(normalized)) addEmail(tokens, normalized);
}

function addHandle(
    tokens: Set<string>,
    value: string,
    platforms: readonly string[],
): void {
    const normalized = normalize(value).replace(/^@/u, '');
    if (normalized.length === 0) return;
    const handle = normalized.toLocaleLowerCase('en-US');
    for (const platform of platforms) {
        const normalizedPlatform = normalize(platform).toLocaleLowerCase('en-US');
        if (normalizedPlatform.length > 0) tokens.add(`handle:${normalizedPlatform}:${handle}`);
    }
}

function addEmail(tokens: Set<string>, value: string): void {
    const normalized = normalize(value);
    if (looksLikeEmail(normalized)) {
        tokens.add(`email:${normalized.toLocaleLowerCase('en-US')}`);
    }
}

function normalize(value: string): string {
    return value.normalize('NFKC').trim();
}

function looksLikeEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+$/u.test(value);
}

function setsIntersect(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    for (const token of left) {
        if (right.has(token)) return true;
    }
    return false;
}

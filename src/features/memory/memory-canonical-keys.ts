import {stableSha256} from '../workflows/engine/common';
import type {MemoryNodeRef} from './memory.contracts';

export const MEMORY_TEAM_ROOT_SUBJECT = '@team';

export type CanonicalClaimSubject =
    | Readonly<{kind: 'team'}>
    | Readonly<{kind: 'refs'; refs: readonly MemoryNodeRef[]}>;

export function canonicalPersonKey(userId: string): string {
    return `sprout-user-${stableSha256(userId).slice('sha256:'.length, 31)}`;
}

export function canonicalTeamKey(teamId: string): string {
    return `sprout-team-${stableSha256(teamId).slice('sha256:'.length, 31)}`;
}

export function isCanonicalPersonKey(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith('sprout-user-');
}

export function isCanonicalTeamKey(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith('sprout-team-');
}

export function canonicalClaimSubjectDigest(subject: CanonicalClaimSubject): string {
    if (subject.kind === 'team') {
        return stableSha256(['memory-claim-subject-v2', MEMORY_TEAM_ROOT_SUBJECT]);
    }
    if (subject.refs.length === 0) {
        throw new TypeError('A claim subject refs list must not be empty.');
    }
    const refs = [...new Map(subject.refs.map((ref) => [
        `${ref.entity}\u0000${ref.id}`,
        {entity: ref.entity, id: ref.id},
    ])).values()].sort((left, right) => left.entity.localeCompare(right.entity)
        || left.id.localeCompare(right.id));
    return stableSha256(['memory-claim-subject-v2', refs]);
}

export function canonicalClaimSlotDigest(input: Readonly<{
    subjectDigest: string;
    attribute: string;
}>): string {
    const attribute = normalizeClaimAttribute(input.attribute);
    if (attribute.length === 0) throw new TypeError('A claim attribute must not be empty.');
    return stableSha256([
        'memory-claim-slot-v2',
        input.subjectDigest,
        attribute,
    ]);
}

export function renderClaimTitle(input: Readonly<{
    subjectTitles?: readonly string[];
    attribute: string;
}>): string {
    const attribute = input.attribute.trim().replace(/\s+/gu, ' ');
    if (attribute.length === 0) throw new TypeError('A claim attribute must not be empty.');
    const subjects = [...new Set((input.subjectTitles ?? [])
        .map((title) => title.trim().replace(/\s+/gu, ' '))
        .filter((title) => title.length > 0))]
        .sort((left, right) => left.localeCompare(right));
    const subject = subjects.length === 0 ? 'Team' : subjects.join(', ');
    return Array.from(`${subject}: ${attribute}`).slice(0, 200).join('');
}

export function normalizeClaimAttribute(attribute: string): string {
    return attribute.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

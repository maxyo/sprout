import {z} from 'zod';
import type {CaseId, PrincipalFixtureSchema} from './contracts';

export type PrincipalFixture = z.infer<typeof PrincipalFixtureSchema>;

export type MintedPrincipal = {
    id: string;
    team: string;
    userId: string;
    teamId: string;
    displayName: string | null;
    timezone: string | null;
    admin: boolean;
    identities: ReadonlyArray<{
        provider: 'slack' | 'telegram' | 'jira' | 'webhook' | 'internal';
        externalId: string;
    }>;
};

const EVAL_PREFIX = 'eval:';
const UNSAFE_SEGMENT = /[^a-z0-9:_-]+/gu;

/**
 * The eval and bench endpoints refuse any principal that is not `eval:`-prefixed, and a
 * benchmark run has no memory reset: fresh ids per trial are the whole isolation story.
 */
export function normalizePrincipalSegment(value: string): string {
    const normalized = value.toLowerCase().replace(UNSAFE_SEGMENT, '-');
    if (!/[a-z0-9]/u.test(normalized)) {
        throw new Error(`Principal segment "${value}" normalizes to nothing addressable`);
    }
    return normalized;
}

export function mintPrincipal(options: {
    runId: string;
    caseId: CaseId;
    trial: number;
    principal: PrincipalFixture;
}): MintedPrincipal {
    const parts = [
        String(options.runId),
        String(options.caseId),
        String(options.trial),
    ].map(normalizePrincipalSegment);
    const user = normalizePrincipalSegment(options.principal.userId ?? options.principal.id);
    const team = normalizePrincipalSegment(options.principal.team);
    const userId = `${EVAL_PREFIX}bench:${parts.join(':')}:${user}`;
    const teamId = `${EVAL_PREFIX}team:bench:${parts.join(':')}:${team}`;
    assertEvalPrincipal(userId, 'userId');
    assertEvalPrincipal(teamId, 'teamId');
    return {
        id: options.principal.id,
        team: options.principal.team,
        userId,
        teamId,
        displayName: options.principal.displayName ?? null,
        timezone: options.principal.timezone ?? null,
        admin: options.principal.admin ?? false,
        identities: options.principal.identities ?? [],
    };
}

export function mintPrincipals(options: {
    runId: string;
    caseId: CaseId;
    trial: number;
    principals: readonly PrincipalFixture[];
}): Map<string, MintedPrincipal> {
    const minted = new Map<string, MintedPrincipal>();
    for (const principal of options.principals) {
        minted.set(principal.id, mintPrincipal({
            runId: options.runId,
            caseId: options.caseId,
            trial: options.trial,
            principal,
        }));
    }
    return minted;
}

export function requirePrincipal(
    minted: ReadonlyMap<string, MintedPrincipal>,
    id: string,
): MintedPrincipal {
    const principal = minted.get(id);
    if (principal === undefined) throw new Error(`Unknown principal ${id}`);
    return principal;
}

function assertEvalPrincipal(value: string, field: string): void {
    if (!value.startsWith(EVAL_PREFIX)) {
        throw new Error(`Minted ${field} ${value} must start with ${EVAL_PREFIX}`);
    }
    if (value.length > 256) {
        throw new Error(`Minted ${field} exceeds 256 characters: ${value}`);
    }
}

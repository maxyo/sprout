import {redactWorkflowSensitive, redactWorkflowSensitiveString} from '../../../src/features/workflows/runtime/workflow-redaction';
import type {EvalCheck} from './case-schema';
import type {CheckContext, CheckResult} from './checks';

export const MAX_MEMORY_FAILURE_DIAGNOSTICS_BYTES = 32 * 1024;
const MAX_ITEMS = 20;
const MAX_STRING_BYTES = 1024;
type DiagnosticRecord = Record<string, unknown>;

export type MemoryFailureDiagnostics = {
    version: 1;
    truncated: boolean;
    steps: DiagnosticRecord[];
    memoryEntries: DiagnosticRecord[];
    candidates: DiagnosticRecord[];
};

const DATA_FIELDS = ['statement', 'title', 'attribute', 'category', 'status', 'state',
    'scope', 'condition', 'qualifier', 'qualifiers', 'value', 'unit', 'observedAt', 'validFrom', 'validTo'];
const SYSTEM_FIELDS = ['sourceKind', 'trustTier', 'confidence', 'observedAt', 'contentUpdatedAt',
    'claimTitle', 'claimAttribute', 'normalizedScalar', 'lifecycleState', 'reviewState',
    'supersededBy', 'validFrom', 'validTo', 'claimSlotDigest', 'subject'];
const NESTED_FIELDS = ['kind', 'entity', 'id', 'refs', 'operation', 'value', 'unit', 'attribute',
    'condition', 'scope', 'key', 'field', 'operator'];

export function captureMemoryFailureDiagnostics(
    previous: MemoryFailureDiagnostics | undefined,
    step: number,
    checks: readonly EvalCheck[],
    results: readonly CheckResult[],
    ctx: CheckContext,
): MemoryFailureDiagnostics | undefined {
    const failures = checks.filter((check, index) => results[index] !== undefined && !results[index]?.ok
        && (check.kind.startsWith('memory_') || check.kind.startsWith('formation_')));
    if (failures.length === 0) return previous;
    const snapshot: MemoryFailureDiagnostics = previous ?? {
        version: 1, truncated: false, steps: [], memoryEntries: [], candidates: [],
    };
    const safe = (value: unknown, depth = 0): unknown => {
        if (typeof value === 'string') {
            const redacted = redactWorkflowSensitiveString(ctx.secrets.filter((secret) => secret.length > 0)
                .reduce((text, secret) => text.split(secret).join('[REDACTED]'), value));
            const bytes = Buffer.from(redacted, 'utf8');
            if (bytes.length <= MAX_STRING_BYTES) return redacted;
            snapshot.truncated = true;
            return bytes.subarray(0, MAX_STRING_BYTES - 16).toString('utf8') + '[TRUNCATED]';
        }
        if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
        if (depth >= 6) { snapshot.truncated = true; return '[TRUNCATED]'; }
        if (Array.isArray(value)) {
            if (value.length > MAX_ITEMS) snapshot.truncated = true;
            return value.slice(0, MAX_ITEMS).map((item) => safe(item, depth + 1));
        }
        if (!isRecord(value)) return null;
        return Object.fromEntries(Object.entries(value).map(([key, nested]) =>
            [String(safe(key, depth + 1)), safe(nested, depth + 1)]));
    };
    const append = (items: DiagnosticRecord[], value: DiagnosticRecord): void => {
        if (items.length >= MAX_ITEMS) { snapshot.truncated = true; return; }
        const sanitized = redactWorkflowSensitive(safe(value));
        if (!isRecord(sanitized)) return;
        items.push(sanitized);
        const sectionBytes = items === snapshot.steps ? 7000 : 12000;
        if (Buffer.byteLength(JSON.stringify(items), 'utf8') > sectionBytes
            || Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_MEMORY_FAILURE_DIAGNOSTICS_BYTES) {
            items.pop();
            snapshot.truncated = true;
        }
    };
    const formation = ctx.formation?.status === 'missing' ? null : ctx.formation;
    append(snapshot.steps, {
        step,
        failedChecks: failures.map((check) => {
            const raw = check as unknown as DiagnosticRecord;
            const match = isRecord(raw.match) ? raw.match : null;
            return {...pick(raw, ['kind', 'principal', 'entity', 'observation', 'subject', 'minTimes', 'maxTimes',
                'actions', 'outcomes', 'includeHistorical', 'includeEnded']), ...(match === null ? {} : {match: {
                ...pick(match, ['entity', 'contains']),
                where: isRecord(match.where) ? pick(match.where, DATA_FIELDS) : {},
                whereMatches: isRecord(match.whereMatches) ? pick(match.whereMatches, DATA_FIELDS) : {},
            }})};
        }),
        stepPrincipal: ctx.memory?.stepPrincipal ?? null,
        memoryCaptured: ctx.memory !== undefined && ctx.memory !== null,
        formationStatus: ctx.formation?.status ?? null,
        formationSourceRunId: ctx.formation?.sourceRunId ?? null,
        formationErrorCode: formation?.errorCode ?? null,
        formationErrorMessage: formation?.errorMessage ?? null,
        evidence: formation?.evidenceRegistry?.entries.slice(0, MAX_ITEMS).map((entry) => ({
            ref: entry.ref, role: entry.role ?? null, author: entry.author?.ref ?? null,
            observedAt: entry.observedAt ?? null,
        })) ?? null,
        eligibilityCaptured: false,
    });
    if ((formation?.evidenceRegistry?.entries.length ?? 0) > MAX_ITEMS) snapshot.truncated = true;
    for (const [principal, state] of Object.entries(ctx.memory?.byPrincipal ?? {})) {
        if (state.truncated) snapshot.truncated = true;
        if (state.historical?.truncated === true) snapshot.truncated = true;
        if (state.ended?.truncated === true) snapshot.truncated = true;
        const views = [
            {kind: 'current', entries: state.entries, validAt: null},
            ...(state.historical === undefined ? [] : [{kind: 'historical',
                entries: state.historical.entries, validAt: state.historical.validAt}]),
            ...(state.ended === undefined ? [] : [{kind: 'ended', entries: state.ended.entries, validAt: null}]),
        ];
        for (const view of views) for (const entry of view.entries) append(snapshot.memoryEntries, {
            ...(view.kind === 'current' ? {} : {view: view.kind, validAt: view.validAt}),
            step, principal, userId: state.userId, teamId: state.teamId,
            entity: entry.entity, id: entry.id,
            createdAt: entry.createdAt, updatedAt: entry.updatedAt,
            data: projectFields(entry.data, DATA_FIELDS),
            system: projectFields(entry.system ?? {}, SYSTEM_FIELDS),
        });
    }
    for (const candidate of formation?.candidates ?? []) {
        if (candidate.diagnostic?.publicationCandidateTruncated === true) snapshot.truncated = true;
        append(snapshot.candidates, {
            step, ref: candidate.ref ?? null, entity: candidate.entity,
            observation: candidate.observation, subjectKind: candidate.subjectKind,
            subjectRefs: candidate.subjectRefs, evidenceRefs: candidate.evidenceRefs,
            diagnostic: {
                ...projectFields(candidate.diagnostic ?? {}, ['attribute', 'subject', 'scalar',
                    'data', 'target', 'observedAt']),
                ...(candidate.diagnostic?.publicationCandidate === undefined ? {} : {
                    publicationCandidate: candidate.diagnostic.publicationCandidate,
                    publicationCandidateTruncated: candidate.diagnostic.publicationCandidateTruncated === true,
                }),
            },
            decision: formation?.decisions.find(({ref}) => ref === candidate.ref)?.action ?? null,
            outcome: formation?.records.find(({ref}) => ref === candidate.ref)?.outcome ?? null,
        });
    }
    return snapshot;
}

function pick(value: DiagnosticRecord, keys: readonly string[]): DiagnosticRecord {
    return Object.fromEntries(keys.filter((key) => Object.prototype.hasOwnProperty.call(value, key))
        .map((key) => [key, value[key]]));
}

function projectFields(value: DiagnosticRecord, keys: readonly string[], depth = 0): DiagnosticRecord {
    return Object.fromEntries(Object.entries(pick(value, keys)).map(([key, nested]) => [key,
        isRecord(nested)
            ? depth >= 2 ? '[TRUNCATED]' : projectFields(nested,
                key === 'data' ? DATA_FIELDS : NESTED_FIELDS, depth + 1)
            : Array.isArray(nested) ? nested.map((item) => isRecord(item)
                ? projectFields(item, NESTED_FIELDS, depth + 1) : item) : nested,
    ]));
}

function isRecord(value: unknown): value is DiagnosticRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

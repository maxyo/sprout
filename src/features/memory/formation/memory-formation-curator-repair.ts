import {z} from 'zod';
import {MEMORY_AUTHOR_REFERENCE_EXPECTATION, MEMORY_SUBJECT_REFERENCE_EXPECTATION, MemoryFormationValidationIssueSchema, MemoryFormationValidationIssuesSchema, type MemoryFormationValidationIssue} from './memory-formation-validation-issue';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';
import type {MemoryCuratorValidationIssue} from './memory-formation-prompts';
import {MemoryFormationModelOutputError} from './memory-formation-model-output';
import {MemoryFormationWireContractError} from './memory-formation-wire-contract';

const MAX_ISSUES = 8;
const MAX_PATH_SEGMENTS = 12;
const MAX_PATH_LENGTH = 160;
const MAX_DIAGNOSTIC_LENGTH = 1_200;
const CONTRACT_TERM = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const FALLBACK_ISSUE: MemoryCuratorValidationIssue = Object.freeze({
    path: '$',
    code: 'canonical_contract_invalid',
    expected: 'the declared memory candidate contract',
});
const validationIssuesByError = new WeakMap<Error, readonly MemoryCuratorValidationIssue[]>();

export function isRepairableCuratorOutputError(error: unknown): boolean {
    return error instanceof z.ZodError
        || error instanceof MemoryFormationWireContractError
        || error instanceof MemoryFormationModelOutputError
            && error.code === 'memory_formation_curator_output_invalid';
}

export function sanitizedCuratorValidationIssues(
    error: unknown,
    canonicalSchema: Readonly<Record<string, unknown>>,
    wireSchema: Readonly<Record<string, unknown>>,
): readonly MemoryCuratorValidationIssue[] {
    if (error instanceof MemoryFormationModelOutputError) {
        return [{
            path: '$',
            code: 'invalid_json',
            expected: 'one JSON object matching the declared response contract',
        }];
    }
    if (error instanceof MemoryFormationWireContractError) {
        return [{
            path: wireErrorPath(error),
            code: `wire_${error.code}`,
            expected: wireErrorExpectation(error.code),
        }];
    }
    if (!(error instanceof z.ZodError)) {
        return [{
            path: '$',
            code: 'canonical_contract_invalid',
            expected: 'the declared memory candidate contract',
        }];
    }
    const contractTerms = collectSchemaPropertyTerms(canonicalSchema, wireSchema);
    const issues: MemoryCuratorValidationIssue[] = [];
    const seen = new Set<string>();
    for (const issue of error.issues) {
        const path = sanitizeValidationPath(issue.path, contractTerms);
        const sanitized = {
            path,
            code: sanitizeZodIssueCode(issue.code),
            expected: zodIssueExpectation(issue.code, path),
        };
        const key = `${sanitized.path}\u0000${sanitized.code}\u0000${sanitized.expected}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push(sanitized);
        if (issues.length >= MAX_ISSUES) break;
    }
    return issues;
}

/**
 * Associates already-sanitized validation coordinates with the durable-safe error that
 * crosses the curator/worker boundary. The defensive normalization here is deliberate:
 * a future caller cannot accidentally turn this diagnostic side channel into a model-output
 * or source-material excerpt.
 */
export function attachCuratorValidationIssues(
    error: Error,
    issues: readonly MemoryCuratorValidationIssue[],
): Error {
    const normalized = normalizeDiagnosticIssues(issues);
    validationIssuesByError.set(error, normalized);
    return error;
}

/** Returns bounded JSON containing schema coordinates and allowlisted contract labels only. */
export function curatorValidationDiagnostic(error: unknown): string | null {
    if (!(error instanceof Error)) return null;
    const issues = validationIssuesByError.get(error);
    if (issues === undefined) return null;
    const retained: MemoryCuratorValidationIssue[] = [];
    for (const issue of issues) {
        const candidate = JSON.stringify([...retained, issue]);
        if (candidate.length > MAX_DIAGNOSTIC_LENGTH) break;
        retained.push(issue);
    }
    return JSON.stringify(retained.length > 0 ? retained : [FALLBACK_ISSUE]);
}

export function curatorValidationIssues(error: unknown): MemoryFormationValidationIssue[] | undefined {
    const serialized = curatorValidationDiagnostic(error);
    if (serialized === null) return undefined;
    const parsed = z.array(MemoryFormationValidationIssueSchema).safeParse(JSON.parse(serialized) as unknown);
    if (!parsed.success) return undefined;
    const retained: MemoryFormationValidationIssue[] = [];
    for (const issue of parsed.data) {
        if (!MemoryFormationValidationIssuesSchema.safeParse([...retained, issue]).success) break;
        retained.push(issue);
    }
    return retained;
}

export function mergeMemoryFormationTokenUsage(
    previous: RunTokenUsage | null,
    current: RunTokenUsage | null,
): RunTokenUsage | null {
    if (previous === null) return current;
    if (current === null) return previous;
    const cachedInputTokens = addNullableTokenCounts(
        previous.cachedInputTokens,
        current.cachedInputTokens,
    );
    return {
        inputTokens: addNullableTokenCounts(previous.inputTokens, current.inputTokens),
        cachedInputTokens,
        outputTokens: addNullableTokenCounts(previous.outputTokens, current.outputTokens),
        totalTokens: addNullableTokenCounts(
            previous.totalTokens ?? null,
            current.totalTokens ?? null,
        ),
        cachedInputStatus: cachedInputTokens === null
            ? previous.cachedInputStatus === 'unsupported'
                && current.cachedInputStatus === 'unsupported'
                ? 'unsupported'
                : 'unavailable'
            : cachedInputTokens === 0 ? 'zero' : 'actual',
        cachedInputSource: previous.cachedInputSource === current.cachedInputSource
            ? previous.cachedInputSource
            : null,
        rawUsage: {segments: [previous.rawUsage ?? null, current.rawUsage ?? null]},
    };
}

function collectSchemaPropertyTerms(
    ...schemas: readonly Readonly<Record<string, unknown>>[]
): ReadonlySet<string> {
    const terms = new Set<string>();
    const visited = new Set<object>();
    const visit = (value: unknown): void => {
        if (value === null || typeof value !== 'object' || visited.has(value)) return;
        visited.add(value);
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        const record = value as Readonly<Record<string, unknown>>;
        const properties = record.properties;
        if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
            for (const term of Object.keys(properties)) {
                if (CONTRACT_TERM.test(term)) terms.add(term);
            }
        }
        for (const nested of Object.values(record)) visit(nested);
    };
    for (const schema of schemas) visit(schema);
    return terms;
}

function normalizeDiagnosticIssues(
    issues: readonly MemoryCuratorValidationIssue[],
): readonly MemoryCuratorValidationIssue[] {
    const normalized: MemoryCuratorValidationIssue[] = [];
    const seen = new Set<string>();
    for (const issue of issues.slice(0, MAX_ISSUES)) {
        const parsed = MemoryFormationValidationIssueSchema.safeParse(issue);
        const safe = parsed.success ? Object.freeze(parsed.data) : FALLBACK_ISSUE;
        const key = `${safe.path}\u0000${safe.code}\u0000${safe.expected}`;
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push(safe);
    }
    return Object.freeze(normalized.length > 0 ? normalized : [FALLBACK_ISSUE]);
}

function sanitizeValidationPath(
    path: readonly PropertyKey[],
    contractTerms: ReadonlySet<string>,
): string {
    let rendered = '$';
    for (const segment of path.slice(0, MAX_PATH_SEGMENTS)) {
        if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0) {
            rendered += `[${segment}]`;
            continue;
        }
        rendered += typeof segment === 'string'
            && CONTRACT_TERM.test(segment)
            && contractTerms.has(segment)
            ? `.${segment}`
            : '.<field>';
    }
    return rendered.slice(0, MAX_PATH_LENGTH);
}

function sanitizeZodIssueCode(code: string): string {
    switch (code) {
        case 'invalid_type':
        case 'invalid_value':
        case 'too_big':
        case 'too_small':
        case 'invalid_format':
        case 'not_multiple_of':
        case 'unrecognized_keys':
        case 'invalid_union':
        case 'invalid_key':
        case 'invalid_element':
        case 'custom':
            return `schema_${code}`;
        default:
            return 'schema_invalid';
    }
}

function zodIssueExpectation(code: string, path: string): string {
    if (/^\$\.candidates\[[0-9]+\]\.subject\.refs\[[0-9]+\]$/u.test(path)) {
        return MEMORY_SUBJECT_REFERENCE_EXPECTATION;
    }
    if (/^\$\.candidates\[[0-9]+\]\.personLink\.subjectRef$/u.test(path)) {
        return MEMORY_AUTHOR_REFERENCE_EXPECTATION;
    }
    switch (code) {
        case 'invalid_type': return 'the declared field type';
        case 'invalid_value': return 'a declared enum or literal';
        case 'too_big': return 'the configured maximum';
        case 'too_small': return 'the configured minimum';
        case 'invalid_format': return 'the declared field format';
        case 'not_multiple_of': return 'the declared numeric multiple';
        case 'unrecognized_keys': return 'only declared object keys';
        case 'invalid_union': return 'one declared union branch';
        case 'invalid_key': return 'a declared object key';
        case 'invalid_element': return 'a declared collection element';
        default: return 'the declared memory candidate constraint';
    }
}

function wireErrorPath(error: MemoryFormationWireContractError): string {
    const path = error.path;
    if (path.length === 3) {
        const candidateIndex = path[1];
        return Number.isSafeInteger(candidateIndex) && candidateIndex >= 0
            ? `$.candidates[${candidateIndex}].dataJson`
            : '$.candidates';
    }
    if (path.length === 5) {
        const candidateIndex = path[1];
        const relationIndex = path[3];
        return Number.isSafeInteger(candidateIndex)
            && candidateIndex >= 0
            && Number.isSafeInteger(relationIndex)
            && relationIndex >= 0
            ? `$.candidates[${candidateIndex}].relations[${relationIndex}].relationDataJson`
            : '$.candidates';
    }
    return '$.candidates';
}

function wireErrorExpectation(code: MemoryFormationWireContractError['code']): string {
    switch (code) {
        case 'invalid_payload_json': return 'valid JSON text for one payload object';
        case 'payload_not_object': return 'JSON text decoding to one object';
        case 'payload_too_large': return 'a payload within the configured byte limit';
        case 'duplicate_payload_key': return 'a JSON object with unique keys';
        case 'batch_too_large': return 'a batch within the configured byte limit';
        default: return 'the declared compact wire contract';
    }
}

function addNullableTokenCounts(left: number | null, right: number | null): number | null {
    return left === null || right === null ? null : left + right;
}

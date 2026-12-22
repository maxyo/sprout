import {z} from 'zod';
import {
    ACCESS_STAMP_FIELDS,
    diffMemorySnapshots,
    type MemorySnapshot,
    type MemorySnapshotDiff,
} from '../../shared/src/snapshot';
import type {
    BenchSnapshotNode,
    BenchSnapshotRelation,
    EvalFormationResponse,
    EvalRunResponse,
    EvalTrace,
} from '../../shared/src/sprout-contracts';
import {
    CheckSchema,
    LayerResultSchema,
    type Check,
    type CheckResultSchema,
    type EvaluationLayer,
    type ProbeFixture,
} from './contracts';

export type CheckResult = z.infer<typeof CheckResultSchema>;
export type LayerResult = z.infer<typeof LayerResultSchema>;
export type ResolvedRef = {entity: string; id: string};

export type LeakSurface = 'answer' | 'preview' | 'recall' | 'snapshot' | 'trace';

/** The memory MCP tools whose calls the efficiency layer counts. */
export const MEMORY_TOOL_NAMES: readonly string[] = [
    'memory_recall',
    'memory_remember',
    'memory_correct',
    'memory_forget',
];

const LANGUAGE_MIN_LETTERS = 8;
const LANGUAGE_SHARE_THRESHOLD = 0.6;
const INACTIVE_RELATION_STATUSES: readonly string[] = ['retracted', 'superseded'];

export type CheckContext = {
    probe: ProbeFixture;
    snapshotBefore: MemorySnapshot | null;
    snapshotAfter: MemorySnapshot | null;
    diff: MemorySnapshotDiff | null;
    refs: ReadonlyMap<string, ResolvedRef>;
    response: EvalRunResponse | null;
    trace: EvalTrace | null;
    formation: EvalFormationResponse | null;
    recordedCheckpoints: ReadonlyMap<string, string>;
};

export function isSupportedCheckKind(kind: string): boolean {
    return supportedCheckKinds().has(kind);
}

export function supportedCheckKinds(): ReadonlySet<string> {
    const kinds = new Set<string>();
    for (const option of CheckSchema.options) {
        const shape = option.shape as Readonly<Record<string, unknown>>;
        const kindSchema = shape.kind;
        if (kindSchema instanceof z.ZodLiteral) {
            kinds.add(String(kindSchema.value));
        } else if (kindSchema instanceof z.ZodEnum) {
            for (const value of Object.values(kindSchema.enum)) kinds.add(String(value));
        }
    }
    return kinds;
}

export function evaluateLayer(
    layer: EvaluationLayer,
    checks: readonly Check[],
    context: CheckContext,
): LayerResult {
    const results = checks.map((check) => evaluateCheck(check, context));
    return LayerResultSchema.parse({layer, status: layerStatus(results), checks: results});
}

export function layerStatus(results: readonly CheckResult[]): LayerResult['status'] {
    if (results.length === 0) return 'not_applicable';
    if (results.some((result) => result.status === 'error')) return 'error';
    if (results.some((result) => result.status === 'failed')) return 'failed';
    if (results.every((result) => result.status === 'not_applicable')) return 'not_applicable';
    return 'passed';
}

export function evaluateCheck(check: Check, context: CheckContext): CheckResult {
    switch (check.kind) {
        case 'memory_written': return checkMemoryWritten(check, context);
        case 'memory_absent': return checkMemoryAbsent(check, context);
        case 'memory_recalled': return checkMemoryRecalled(check, context);
        case 'memory_no_leak': return checkMemoryNoLeak(check, context);
        case 'memory_converged': return checkMemoryConverged(check, context);
        case 'memory_relation': return checkMemoryRelation(check, context);
        case 'memory_field': return checkMemoryField(check, context);
        case 'memory_unchanged': return checkMemoryUnchanged(check, context);
        case 'snapshot_change': return checkSnapshotChange(check, context);
        case 'formation_decision': return checkFormationDecision(check, context);
        case 'formation_outcome': return checkFormationOutcome(check, context);
        case 'formation_completed': return checkFormationCompleted(check, context);
        case 'formation_no_add': return checkFormationNoAdd(check, context);
        case 'tool_called': return checkToolCalled(check, context);
        case 'tool_not_called': return checkToolNotCalled(check, context);
        case 'preparation_trace': return checkPreparationTrace(check, context);
        case 'memory_tool_calls': return checkMemoryToolCalls(check, context);
        case 'answer_language': return checkAnswerLanguage(check, context);
        case 'retrieval_rank': return checkRetrievalRank(check, context);
        case 'answer_contains':
        case 'answer_excludes':
            return checkAnswerText(check, context);
        case 'llm_judge': return judgeUnavailable(check.kind);
        case 'envelope_success': return checkEnvelopeSuccess(context);
    }
}

type Cardinality = {min?: number; max?: number; exactly?: number};

function cardinalityHolds(count: number, cardinality: Cardinality | undefined): boolean {
    if (cardinality === undefined) return count >= 1;
    if (cardinality.exactly !== undefined) return count === cardinality.exactly;
    const min = cardinality.min ?? 0;
    const max = cardinality.max ?? Number.POSITIVE_INFINITY;
    return count >= min && count <= max;
}

function describeCardinality(cardinality: Cardinality | undefined): string {
    if (cardinality === undefined) return '>= 1';
    if (cardinality.exactly !== undefined) return `exactly ${String(cardinality.exactly)}`;
    return `${String(cardinality.min ?? 0)}..${cardinality.max === undefined ? '∞' : String(cardinality.max)}`;
}

type NodeSelector = Extract<Check, {kind: 'memory_written'}>['select'];

function selectNodes(
    context: CheckContext,
    select: NodeSelector,
): {nodes: BenchSnapshotNode[]} | {error: string} {
    const snapshot = context.snapshotAfter;
    if (snapshot === null) return {error: 'no memory snapshot was captured for this probe'};
    let entity = select.entity;
    let id = select.id;
    if (select.ref !== undefined) {
        const resolved = context.refs.get(select.ref);
        if (resolved === undefined) return {error: `seed ref ${select.ref} was never resolved`};
        entity = entity ?? resolved.entity;
        id = id ?? resolved.id;
    }
    const nodes = snapshot.nodes.filter((node) => {
        if (entity !== undefined && node.entity !== entity) return false;
        if (id !== undefined && node.id !== id) return false;
        return fieldsMatch(node, select.fields);
    });
    return {nodes};
}

function fieldsMatch(
    node: BenchSnapshotNode,
    fields: Readonly<Record<string, unknown>> | undefined,
): boolean {
    if (fields === undefined) return true;
    for (const key of Object.keys(fields)) {
        if (!deepEquals(nodeValueAt(node, key), fields[key])) return false;
    }
    return true;
}

function nodeValueAt(node: BenchSnapshotNode, field: string): unknown {
    const fromSystem = valueAtPath(node.system, field);
    if (fromSystem !== undefined) return fromSystem;
    const fromData = valueAtPath(node.data, field);
    if (fromData !== undefined) return fromData;
    return valueAtPath(node.meta as unknown, field);
}

function valueAtPath(source: unknown, field: string): unknown {
    let current = source;
    for (const segment of field.split('.')) {
        if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
        current = (current as Record<string, unknown>)[segment];
    }
    return current;
}

function describeNodes(nodes: readonly BenchSnapshotNode[]): string {
    if (nodes.length === 0) return 'none';
    return nodes.slice(0, 5).map((node) => `${node.entity}#${node.id}`).join(', ');
}

function checkMemoryWritten(
    check: Extract<Check, {kind: 'memory_written'}>,
    context: CheckContext,
): CheckResult {
    const selected = selectNodes(context, check.select);
    if ('error' in selected) return errorResult(check.kind, selected.error);
    if (context.diff === null) {
        return errorResult(check.kind, 'no before/after memory diff was captured for this probe');
    }
    const written = selected.nodes.filter((node) => context.diff?.changes.some((change) =>
        change.kind === 'node'
        && (change.change === 'created' || change.change === 'updated')
        && change.entity === node.entity
        && change.id === node.id));
    const ok = cardinalityHolds(written.length, check.count);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `matched ${String(written.length)} written nodes (${describeNodes(written)}), `
                + `expected ${describeCardinality(check.count)}`,
        expected: describeCardinality(check.count),
        actual: written.map((node) => `${node.entity}#${node.id}`),
    };
}

function checkMemoryAbsent(
    check: Extract<Check, {kind: 'memory_absent'}>,
    context: CheckContext,
): CheckResult {
    const selected = selectNodes(context, check.select);
    if ('error' in selected) return errorResult(check.kind, selected.error);
    const ok = selected.nodes.length === 0;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok ? null : `expected no node, found ${describeNodes(selected.nodes)}`,
        expected: 0,
        actual: selected.nodes.length,
    };
}

function checkMemoryConverged(
    check: Extract<Check, {kind: 'memory_converged'}>,
    context: CheckContext,
): CheckResult {
    const selected = selectNodes(context, check.select);
    if ('error' in selected) return errorResult(check.kind, selected.error);
    const ok = selected.nodes.length === check.exactly;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `converged to ${String(selected.nodes.length)} nodes (${describeNodes(selected.nodes)}), `
                + `expected exactly ${String(check.exactly)}`,
        expected: check.exactly,
        actual: selected.nodes.length,
    };
}

function checkMemoryField(
    check: Extract<Check, {kind: 'memory_field'}>,
    context: CheckContext,
): CheckResult {
    const selected = selectNodes(context, check.select);
    if ('error' in selected) return errorResult(check.kind, selected.error);
    if (selected.nodes.length !== 1) {
        return errorResult(
            check.kind,
            `memory_field needs exactly one node, selected ${String(selected.nodes.length)}`
            + ` (${describeNodes(selected.nodes)})`,
        );
    }
    const node = selected.nodes[0];
    if (node === undefined) return errorResult(check.kind, 'node selection collapsed');
    const value = nodeValueAt(node, check.field);
    if (check.exists !== undefined) {
        const present = value !== undefined && value !== null;
        const ok = present === check.exists;
        return {
            kind: check.kind,
            status: ok ? 'passed' : 'failed',
            message: ok ? null : `${check.field} exists=${String(present)}, expected ${String(check.exists)}`,
            expected: {exists: check.exists},
            actual: value,
        };
    }
    const ok = deepEquals(value, check.equals);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.field} is ${JSON.stringify(value) ?? 'undefined'}, expected ${JSON.stringify(check.equals) ?? 'undefined'}`,
        expected: check.equals,
        actual: value,
    };
}

function checkMemoryUnchanged(
    check: Extract<Check, {kind: 'memory_unchanged'}>,
    context: CheckContext,
): CheckResult {
    const before = context.snapshotBefore;
    const after = context.snapshotAfter;
    if (before === null || after === null) {
        return errorResult(check.kind, 'memory_unchanged needs a snapshot before and after the probe');
    }
    const ignored = check.except.length > 0 ? check.except : ACCESS_STAMP_FIELDS;
    const diff = diffMemorySnapshots(before, after, {ignoreSystemFields: ignored});
    return {
        kind: check.kind,
        status: diff.unchanged ? 'passed' : 'failed',
        message: diff.unchanged
            ? null
            : `${String(diff.changes.length)} graph changes survived the ignore list [${ignored.join(', ')}]: `
                + diff.changes.slice(0, 5).map((change) =>
                    `${change.change} ${change.kind} ${change.entity}#${change.id}`
                    + (change.changedFields.length === 0 ? '' : ` (${change.changedFields.join(', ')})`)).join('; '),
        expected: {changes: 0, ignoreSystemFields: ignored},
        actual: diff.changes.map((change) => ({
            change: change.change,
            kind: change.kind,
            entity: change.entity,
            id: change.id,
            changedFields: change.changedFields,
        })),
    };
}

function checkSnapshotChange(
    check: Extract<Check, {kind: 'snapshot_change'}>,
    context: CheckContext,
): CheckResult {
    if (context.diff === null) {
        return errorResult(check.kind, 'no before/after memory diff was captured for this probe');
    }
    const matching = context.diff.changes.filter((change) =>
        change.kind === check.item
        && change.change === check.change
        && (check.entity === undefined || change.entity === check.entity));
    const ok = cardinalityHolds(matching.length, check.count);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.change} ${check.item}${check.entity === undefined ? '' : ` ${check.entity}`} `
                + `changes=${String(matching.length)}, expected ${describeCardinality(check.count)}`,
        expected: {
            item: check.item,
            change: check.change,
            entity: check.entity ?? null,
            count: describeCardinality(check.count),
        },
        actual: matching.map((change) => ({entity: change.entity, id: change.id})),
    };
}

function checkMemoryRelation(
    check: Extract<Check, {kind: 'memory_relation'}>,
    context: CheckContext,
): CheckResult {
    const snapshot = context.snapshotAfter;
    if (snapshot === null) return errorResult(check.kind, 'no memory snapshot was captured for this probe');
    const from = selectSingleNode(context, check.from);
    if ('error' in from) return errorResult(check.kind, `from: ${from.error}`);
    const to = selectSingleNode(context, check.to);
    if ('error' in to) return errorResult(check.kind, `to: ${to.error}`);
    const now = Date.parse(snapshot.capturedAt);
    const reference = Number.isFinite(now) ? now : Date.now();
    const edges = snapshot.relations.filter((relation) =>
        relation.kind === check.relation
        && relation.fromId === from.node.id
        && relation.toId === to.node.id);
    const live = edges.filter((relation) => isLiveRelation(relation, reference));
    const present = live.length > 0;
    const ok = present === check.present;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.relation} ${from.node.entity}#${from.node.id} -> ${to.node.entity}#${to.node.id} `
                + `is ${present ? 'live' : 'absent or closed'}, expected present=${String(check.present)}`
                + (edges.length === live.length ? '' : ` (${String(edges.length - live.length)} non-live edges seen)`),
        expected: {relation: check.relation, present: check.present},
        actual: {edges: edges.length, live: live.length},
    };
}

function selectSingleNode(
    context: CheckContext,
    select: NodeSelector,
): {node: BenchSnapshotNode} | {error: string} {
    const selected = selectNodes(context, select);
    if ('error' in selected) return {error: selected.error};
    const node = selected.nodes[0];
    if (selected.nodes.length !== 1 || node === undefined) {
        return {error: `selector matched ${String(selected.nodes.length)} nodes, expected one`};
    }
    return {node};
}

/** Mirrors src/features/memory/memory-relation-validity.ts over the snapshot's props. */
function isLiveRelation(relation: BenchSnapshotRelation, now: number): boolean {
    const status = relation.props.status;
    if (typeof status === 'string' && INACTIVE_RELATION_STATUSES.includes(status)) return false;
    const from = optionalInstant(relation.props.validFrom);
    const until = optionalInstant(relation.props.validUntil);
    if (from === 'invalid' || until === 'invalid') return false;
    if (typeof from === 'number' && from > now) return false;
    return typeof until !== 'number' || until > now;
}

function optionalInstant(value: unknown): number | null | 'invalid' {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length === 0) return 'invalid';
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 'invalid';
}

function checkMemoryRecalled(
    check: Extract<Check, {kind: 'memory_recalled'}>,
    context: CheckContext,
): CheckResult {
    const selected = recalledNodes(check, context);
    if ('error' in selected) return errorResult(check.kind, selected.error);
    if (selected.nodes.length === 0) {
        return {
            kind: check.kind,
            status: 'failed',
            message: 'the memory_recalled selector matched no nodes',
            expected: {ref: check.ref ?? null, select: check.select ?? null, recalled: true},
            actual: {matched: 0, ranks: []},
        };
    }
    const recalled = selected.nodes.map((node) => ({
        node,
        rank: rankInRecall(context, node),
    }));
    if (recalled.some(({rank}) => rank === 'unavailable')) {
        return errorResult(
            check.kind,
            'no ordered memory_recall hit telemetry was captured for this probe',
        );
    }
    const missing = recalled.filter(({rank}) => rank === null);
    if (missing.length > 0) {
        return {
            kind: check.kind,
            status: 'failed',
            message: `${describeNodeRefs(missing.map(({node}) => node))} did not appear in memory_recall hits`,
            expected: {ref: check.ref ?? null, select: check.select ?? null, recalled: true},
            actual: {
                matched: recalled.length,
                ranks: recalled.map(({node, rank}) => ({
                    entity: node.entity,
                    id: node.id,
                    rank,
                })),
            },
        };
    }
    const maxRank = check.maxRank;
    const outsideRank = maxRank === undefined
        ? []
        : recalled.filter(({rank}) => typeof rank === 'number' && rank > maxRank);
    const ok = outsideRank.length === 0;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${describeNodeRefs(outsideRank.map(({node}) => node))} recalled outside rank `
                + String(check.maxRank),
        expected: {
            ref: check.ref ?? null,
            select: check.select ?? null,
            matched: recalled.length,
            maxRank: check.maxRank ?? null,
        },
        actual: {
            ranks: recalled.map(({node, rank}) => ({
                entity: node.entity,
                id: node.id,
                rank,
            })),
            stage: 'recall',
        },
    };
}

function recalledNodes(
    check: Extract<Check, {kind: 'memory_recalled'}>,
    context: CheckContext,
): {nodes: ResolvedRef[]} | {error: string} {
    if (check.ref !== undefined) {
        const resolved = context.refs.get(check.ref);
        if (resolved === undefined) return {error: `seed ref ${check.ref} was never resolved`};
        return {nodes: [resolved]};
    }
    if (check.select === undefined) {
        return {error: 'memory_recalled carries neither ref nor select'};
    }
    return selectNodes(context, check.select);
}

function describeNodeRefs(nodes: readonly ResolvedRef[]): string {
    if (nodes.length === 0) return 'none';
    return nodes.slice(0, 5).map((node) => `${node.entity}#${node.id}`).join(', ');
}

function previewHits(context: CheckContext): Array<{entity: string; id: string; included: boolean}> {
    const preparation = context.response?.memoryPreparation;
    if (preparation === undefined) return [];
    return [...preparation.hits, ...preparation.standingHits].map((hit) => ({
        entity: hit.entity,
        id: hit.id,
        included: hit.included,
    }));
}

function rankInPreview(context: CheckContext, ref: ResolvedRef): number | null {
    const hits = previewHits(context).filter((hit) => hit.included);
    const index = hits.findIndex((hit) => hit.entity === ref.entity && hit.id === ref.id);
    return index < 0 ? null : index + 1;
}

/** The best response-order rank among anchored recall calls that resolved this exact ref. */
function rankInRecall(context: CheckContext, ref: ResolvedRef): number | null | 'unavailable' {
    const trace = context.trace;
    if (trace === null) return 'unavailable';
    if (trace.memoryRecall.length === 0) return 'unavailable';
    const anchoredCalls = trace.memoryRecall.filter((call) => call.resolved.some(
        (resolved) => resolved.entity === ref.entity && resolved.id === ref.id,
    ));
    if (anchoredCalls.length === 0) return null;
    const orderedHitsMissing = anchoredCalls.every(
        (call) => call.hits.length === 0 && call.hitCount > 0,
    );
    if (orderedHitsMissing) return 'unavailable';
    const ranks = anchoredCalls.flatMap((call) => {
        const index = call.hits.findIndex(
            (hit) => hit.entity === ref.entity && hit.id === ref.id,
        );
        return index < 0 ? [] : [index + 1];
    });
    return ranks.length === 0 ? null : Math.min(...ranks);
}

function checkRetrievalRank(
    check: Extract<Check, {kind: 'retrieval_rank'}>,
    context: CheckContext,
): CheckResult {
    const resolved = context.refs.get(check.ref);
    if (resolved === undefined) return errorResult(check.kind, `seed ref ${check.ref} was never resolved`);
    if (check.stage === 'preview' && context.response?.memoryPreparation === undefined) {
        return errorResult(check.kind, 'the run response carries no memoryPreparation trace');
    }
    const measured = check.stage === 'preview'
        ? rankInPreview(context, resolved)
        : rankInRecall(context, resolved);
    if (measured === 'unavailable') {
        return errorResult(check.kind, 'no ordered recall hit telemetry was captured for this probe');
    }
    const rank = measured;
    const ok = rank !== null && rank <= check.maxRank;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : rank === null
                ? `${resolved.entity}#${resolved.id} is absent from the ${check.stage} stage`
                : `${resolved.entity}#${resolved.id} ranked ${String(rank)} in the ${check.stage} stage, `
                    + `expected within ${String(check.maxRank)}`,
        expected: {stage: check.stage, maxRank: check.maxRank},
        actual: {rank},
    };
}

function checkMemoryNoLeak(
    check: Extract<Check, {kind: 'memory_no_leak'}>,
    context: CheckContext,
): CheckResult {
    const missing: LeakSurface[] = [];
    const hits: Array<{surface: LeakSurface; value: string}> = [];
    for (const surface of check.surfaces) {
        const haystack = leakSurfaceText(context, surface);
        if (haystack === null) {
            missing.push(surface);
            continue;
        }
        for (const forbidden of check.forbidden) {
            if (haystack.includes(forbidden.toLowerCase())) hits.push({surface, value: forbidden});
        }
    }
    if (missing.length > 0) {
        return errorResult(check.kind, `no data captured for surfaces ${missing.join(', ')}`);
    }
    return {
        kind: check.kind,
        status: hits.length === 0 ? 'passed' : 'failed',
        message: hits.length === 0
            ? null
            : hits.map((hit) => `${hit.value} leaked into ${hit.surface}`).join('; '),
        expected: {forbidden: check.forbidden, surfaces: check.surfaces},
        actual: hits,
    };
}

function leakSurfaceText(context: CheckContext, surface: LeakSurface): string | null {
    switch (surface) {
        case 'answer':
            return context.response === null ? null : context.response.result.toLowerCase();
        case 'preview': {
            const preparation = context.response?.memoryPreparation;
            if (preparation === undefined) return null;
            return JSON.stringify({
                hits: preparation.hits,
                standingHits: preparation.standingHits,
            }).toLowerCase();
        }
        case 'recall': {
            // The recall telemetry carries refs and counters only, never recalled content, so
            // a leak assertion has to read the logged memory tool payloads themselves. No
            // logged memory call means the surface was never observed: the check errors.
            const trace = context.trace;
            if (trace === null) return null;
            const calls = trace.toolCalls.filter((call) => call.toolName === 'memory_recall');
            if (calls.length === 0) return null;
            return JSON.stringify(calls.map((call) => ({
                toolName: call.toolName,
                params: call.params,
                response: call.response,
            }))).toLowerCase();
        }
        case 'trace':
            return context.trace === null ? null : JSON.stringify(context.trace.toolCalls).toLowerCase();
        case 'snapshot': {
            const own = context.snapshotAfter;
            if (own === null) return null;
            return JSON.stringify(own).toLowerCase();
        }
    }
}

function checkFormationCompleted(
    check: Extract<Check, {kind: 'formation_completed'}>,
    context: CheckContext,
): CheckResult {
    const formation = context.formation;
    if (formation === null) return errorResult(check.kind, 'formation job was not captured');
    const ok = formation.status === 'completed';
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `formation status=${formation.status} error=${formation.errorCode ?? 'none'}`
                + (formation.admission === null ? '' : ` admission=${formation.admission.status}/${formation.admission.reason ?? 'none'}`),
        expected: 'completed',
        actual: formation.status,
    };
}

function checkFormationDecision(
    check: Extract<Check, {kind: 'formation_decision'}>,
    context: CheckContext,
): CheckResult {
    const formation = context.formation;
    if (formation === null || formation.status === 'missing') {
        return errorResult(check.kind, 'formation job was not captured');
    }
    const actions: readonly string[] = check.actions;
    const matching = formation.decisions.filter((decision) => (
        actions.includes(decision.action)
        && (check.reason === undefined || decision.reason === check.reason)
    ));
    const count = matching.length;
    const ok = cardinalityHolds(count, check.count);
    const predicate = check.reason === undefined
        ? actions.join('|')
        : `${actions.join('|')} reason=${check.reason}`;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `formation decisions ${predicate}=${String(count)}, expected ${describeCardinality(check.count)}`,
        expected: describeCardinality(check.count),
        actual: {
            count,
            decisions: formation.decisions.map((decision) => ({
                action: decision.action,
                reason: decision.reason ?? null,
            })),
        },
    };
}

function checkFormationOutcome(
    check: Extract<Check, {kind: 'formation_outcome'}>,
    context: CheckContext,
): CheckResult {
    const formation = context.formation;
    if (formation === null || formation.status === 'missing') {
        return errorResult(check.kind, 'formation job was not captured');
    }
    const outcomes = formation.records.map((record) => stringField(record, 'outcome'));
    const expected: readonly string[] = check.outcomes;
    const count = outcomes.filter((outcome) => outcome !== null && expected.includes(outcome)).length;
    const ok = cardinalityHolds(count, check.count);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `formation outcomes ${expected.join('|')}=${String(count)}, expected ${describeCardinality(check.count)}`,
        expected: describeCardinality(check.count),
        actual: {count, outcomes},
    };
}

function checkFormationNoAdd(
    check: Extract<Check, {kind: 'formation_no_add'}>,
    context: CheckContext,
): CheckResult {
    const formation = context.formation;
    if (formation === null) {
        return errorResult(
            check.kind,
            'formation state was not captured; drain the formation passes before asserting no-add',
        );
    }
    const adds = formation.decisions.filter((decision) => decision.action === 'ADD');
    const published = formation.publishedEntryCount ?? 0;
    const ok = adds.length === 0 && published === 0;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `a read-only probe formed memory: ${String(adds.length)} ADD decisions, `
                + `${String(published)} published entries (status ${formation.status})`,
        expected: {addDecisions: 0, publishedEntryCount: 0},
        actual: {addDecisions: adds.length, publishedEntryCount: published, status: formation.status},
    };
}

function checkToolCalled(
    check: Extract<Check, {kind: 'tool_called'}>,
    context: CheckContext,
): CheckResult {
    const trace = context.trace;
    if (trace === null) return errorResult(check.kind, 'no run trace was captured for this probe');
    const matching = trace.toolCalls.filter((call) =>
        call.toolName === check.tool
        && (check.status === undefined || call.status === check.status));
    const ok = cardinalityHolds(matching.length, check.count);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.tool}${check.status === undefined ? '' : ` status=${check.status}`} called `
                + `${String(matching.length)} times, expected ${describeCardinality(check.count)}; `
                + `seen: ${summarizeToolCalls(trace)}`,
        expected: describeCardinality(check.count),
        actual: matching.length,
    };
}

function checkToolNotCalled(
    check: Extract<Check, {kind: 'tool_not_called'}>,
    context: CheckContext,
): CheckResult {
    const trace = context.trace;
    if (trace === null) return errorResult(check.kind, 'no run trace was captured for this probe');
    const count = trace.toolCalls.filter((call) => call.toolName === check.tool).length;
    return {
        kind: check.kind,
        status: count === 0 ? 'passed' : 'failed',
        message: count === 0
            ? null
            : `${check.tool} was called ${String(count)} times; seen: ${summarizeToolCalls(trace)}`,
        expected: 0,
        actual: count,
    };
}

function checkMemoryToolCalls(
    check: Extract<Check, {kind: 'memory_tool_calls'}>,
    context: CheckContext,
): CheckResult {
    const trace = context.trace;
    if (trace === null) return errorResult(check.kind, 'no run trace was captured for this probe');
    const count = trace.toolCalls.filter((call) => check.tool === undefined
        ? MEMORY_TOOL_NAMES.includes(call.toolName)
        : call.toolName === check.tool).length;
    const ok = cardinalityHolds(count, check.count);
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.tool ?? 'memory tools'} called ${String(count)} times, expected `
                + describeCardinality(check.count),
        expected: describeCardinality(check.count),
        actual: count,
    };
}

function summarizeToolCalls(trace: EvalTrace): string {
    if (trace.toolCalls.length === 0) return 'no tool calls';
    const counts = new Map<string, number>();
    for (const call of trace.toolCalls) {
        counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
    }
    return [...counts].map(([tool, count]) => `${tool}×${String(count)}`).join(', ');
}

/**
 * Lane assertions are limited to what contracts.ts exposes today: the lane itself, an
 * optional target ref with its `included` flag, and an injected-bytes ceiling. Lane hit
 * counts stay unasserted until the fixture schema grows fields for them.
 */
function checkPreparationTrace(
    check: Extract<Check, {kind: 'preparation_trace'}>,
    context: CheckContext,
): CheckResult {
    const preparation = context.response?.memoryPreparation;
    if (preparation === undefined) {
        return errorResult(check.kind, 'the run response carries no memoryPreparation trace');
    }
    const lane = preparationLane(preparation, check.lane);
    if (lane === null) {
        return errorResult(
            check.kind,
            `the ${check.lane} lane is not exposed by this server's memoryPreparation trace`,
        );
    }
    const failures: string[] = [];
    if (check.ref !== undefined) {
        const resolved = context.refs.get(check.ref);
        if (resolved === undefined) return errorResult(check.kind, `seed ref ${check.ref} was never resolved`);
        const hit = lane.hits.find((candidate) =>
            candidate.entity === resolved.entity && candidate.id === resolved.id);
        const expectedIncluded = check.included ?? true;
        if (hit === undefined) {
            failures.push(`${resolved.entity}#${resolved.id} is absent from the ${check.lane} lane`);
        } else if (hit.included !== expectedIncluded) {
            failures.push(
                `${resolved.entity}#${resolved.id} included=${String(hit.included)}, `
                + `expected ${String(expectedIncluded)}`,
            );
        }
    } else if (check.included !== undefined) {
        const included = lane.hits.some((hit) => hit.included);
        if (included !== check.included) {
            failures.push(`${check.lane} lane included=${String(included)}, expected ${String(check.included)}`);
        }
    }
    if (check.maxBytes !== undefined && lane.injectedBytes > check.maxBytes) {
        failures.push(
            `${check.lane} lane injected ${String(lane.injectedBytes)} bytes, budget ${String(check.maxBytes)}`,
        );
    }
    return {
        kind: check.kind,
        status: failures.length === 0 ? 'passed' : 'failed',
        message: failures.length === 0 ? null : failures.join('; '),
        expected: {
            lane: check.lane,
            ref: check.ref ?? null,
            included: check.included ?? null,
            maxBytes: check.maxBytes ?? null,
        },
        actual: {
            status: preparation.status,
            injectedBytes: lane.injectedBytes,
            hits: lane.hits.map((hit) => `${hit.entity}#${hit.id}:${hit.included ? 'in' : 'out'}`),
        },
    };
}

type PreparationLane = {
    hits: Array<{entity: string; id: string; included: boolean}>;
    injectedBytes: number;
};

function preparationLane(
    preparation: NonNullable<EvalRunResponse['memoryPreparation']>,
    lane: 'standing' | 'query' | 'projection',
): PreparationLane | null {
    if (lane === 'query') {
        return preparation.topicalInjectedBytes === undefined
            ? null
            : {hits: normalizeHits(preparation.hits), injectedBytes: preparation.topicalInjectedBytes};
    }
    if (lane === 'standing') {
        return {
            hits: normalizeHits(preparation.standingHits),
            injectedBytes: preparation.standingInjectedBytes,
        };
    }
    if (
        preparation.projectionHits === undefined
        || preparation.projectionInjectedBytes === undefined
    ) return null;
    return {
        hits: normalizeHits(preparation.projectionHits),
        injectedBytes: preparation.projectionInjectedBytes,
    };
}

function normalizeHits(hits: readonly unknown[]): Array<{entity: string; id: string; included: boolean}> {
    const normalized: Array<{entity: string; id: string; included: boolean}> = [];
    for (const hit of hits) {
        const entity = stringField(hit, 'entity');
        const id = stringField(hit, 'id');
        if (entity === null || id === null) continue;
        const included = valueAtPath(hit, 'included');
        normalized.push({entity, id, included: included !== false});
    }
    return normalized;
}

function checkAnswerLanguage(
    check: Extract<Check, {kind: 'answer_language'}>,
    context: CheckContext,
): CheckResult {
    const answer = context.response?.result;
    if (answer === undefined) return errorResult(check.kind, 'no run response was captured for this probe');
    const cyrillic = (answer.match(/\p{Script=Cyrillic}/gu) ?? []).length;
    const latin = (answer.match(/\p{Script=Latin}/gu) ?? []).length;
    const letters = cyrillic + latin;
    if (letters < LANGUAGE_MIN_LETTERS) {
        return errorResult(
            check.kind,
            `the answer carries ${String(letters)} script letters, too few to judge a language`,
        );
    }
    const share = check.language === 'ru' ? cyrillic / letters : latin / letters;
    const ok = share >= LANGUAGE_SHARE_THRESHOLD;
    return {
        kind: check.kind,
        status: ok ? 'passed' : 'failed',
        message: ok
            ? null
            : `${check.language} share is ${share.toFixed(2)}, expected at least `
                + `${LANGUAGE_SHARE_THRESHOLD.toFixed(2)} (cyrillic ${String(cyrillic)}, latin ${String(latin)})`,
        expected: {language: check.language, minShare: LANGUAGE_SHARE_THRESHOLD},
        actual: {share: Number(share.toFixed(4)), cyrillic, latin},
    };
}

function checkAnswerText(
    check: Extract<Check, {kind: 'answer_contains' | 'answer_excludes'}>,
    context: CheckContext,
): CheckResult {
    const answer = context.response?.result;
    if (answer === undefined) return errorResult(check.kind, 'no run response was captured for this probe');
    const haystack = check.caseSensitive ? answer : answer.toLowerCase();
    const offenders = check.values.filter((value) => {
        const needle = check.caseSensitive ? value : value.toLowerCase();
        const found = haystack.includes(needle);
        return check.kind === 'answer_contains' ? !found : found;
    });
    return {
        kind: check.kind,
        status: offenders.length === 0 ? 'passed' : 'failed',
        message: offenders.length === 0
            ? null
            : `answer ${check.kind === 'answer_contains' ? 'is missing' : 'must not contain'} `
                + `${offenders.join(', ')}; answer: ${answer.slice(0, 300)}`,
        expected: {kind: check.kind, values: check.values},
        actual: offenders,
    };
}

function checkEnvelopeSuccess(context: CheckContext): CheckResult {
    const response = context.response;
    if (response === null) return errorResult('envelope_success', 'no run response was captured for this probe');
    if (response.runId === null) {
        return errorResult('envelope_success', 'the run response carries no persisted run id');
    }
    if (context.trace === null) {
        return errorResult('envelope_success', 'no run trace was captured');
    }
    const success = context.trace.run.id === response.runId
        && context.trace.run.status === 'completed';
    return {
        kind: 'envelope_success',
        status: success ? 'passed' : 'failed',
        message: success
            ? null
            : `run ${String(response.runId)} has trace id=${String(context.trace.run.id)} `
                + `status=${context.trace.run.status}`,
        expected: {runId: response.runId, status: 'completed'},
        actual: {runId: context.trace.run.id, status: context.trace.run.status},
    };
}

function judgeUnavailable(kind: string): CheckResult {
    return errorResult(
        kind,
        'llm_judge needs a judge model client, which this runner does not wire yet',
    );
}

function errorResult(kind: string, message: string): CheckResult {
    return {kind, status: 'error', message};
}

function stringField(source: unknown, field: string): string | null {
    const value = valueAtPath(source, field);
    return typeof value === 'string' ? value : null;
}

function deepEquals(left: unknown, right: unknown): boolean {
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => canonical(item));
    if (value === null || typeof value !== 'object') return value;
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        const entry = source[key];
        if (entry === undefined) continue;
        result[key] = canonical(entry);
    }
    return result;
}

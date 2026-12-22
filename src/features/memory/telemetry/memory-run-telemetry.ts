/**
 * Process-local diagnostic sink for memory run telemetry.
 *
 * It is read by the eval overlay inside the same process (`GET /eval/formation/:sourceRunId`
 * and `GET /eval/trace/:runId`) and by the bounded next-turn formation lifecycle notice. It
 * persists nothing itself. Deferred state is recovered from the durable job/outbox lifecycle,
 * and genuine skipped admission is recovered from the source run after a restart. The production
 * aggregate telemetry path stays Prometheus.
 *
 * Both maps are bounded: at most MEMORY_RUN_TELEMETRY_MAX_RUNS run ids with FIFO eviction of the
 * oldest id, and at most MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN entries per run id, after which
 * further records for that id are dropped instead of appended.
 */

export const MEMORY_RUN_TELEMETRY_MAX_RUNS = 512;
export const MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN = 32;
export const MEMORY_RECALL_TELEMETRY_MAX_HITS = 64;

export type MemoryFormationAdmissionTelemetry = Readonly<{
    status: 'admitted' | 'deferred' | 'skipped';
    reason: string | null;
    recordedAt: string;
    availableAt: string | null;
}>;

export type MemoryFormationPhaseTelemetry = Readonly<{
    phase: 'extraction' | 'reconciliation' | 'consolidation';
    provider: string;
    model: string;
    tokens: Readonly<{
        input: number | null;
        cachedInput: number | null;
        output: number | null;
    }>;
    tokenUsageComplete: boolean;
    modelCallCount: number;
    modelCallCountComplete: boolean;
    repairCount: number;
    durationMs: number;
}>;

export type MemoryRecallTargetRef = Readonly<{entity: string; id: string}>;

export type MemoryRecallTelemetry = Readonly<{
    callIndex: number;
    targets: readonly MemoryRecallTargetRef[];
    resolved: readonly MemoryRecallTargetRef[];
    missing: readonly MemoryRecallTargetRef[];
    /**
     * The recalled hits in response order, truncated to MEMORY_RECALL_TELEMETRY_MAX_HITS.
     * `targets`/`resolved` describe the anchor alone, so ranking a retrieval position needs
     * this list.
     */
    hits: readonly MemoryRecallTargetRef[];
    hitCount: number;
    relationCount: number;
    omitted: Readonly<{hits: number; relations: number; contract: boolean}>;
    bytes: Readonly<{response: number; budget: number}>;
}>;

type FormationTelemetryEntry = {
    admission: MemoryFormationAdmissionTelemetry | null;
    phases: MemoryFormationPhaseTelemetry[];
};

export type MemoryFormationTelemetry = Readonly<{
    admission: MemoryFormationAdmissionTelemetry | null;
    phases: readonly MemoryFormationPhaseTelemetry[];
}>;

const formation = new Map<number, FormationTelemetryEntry>();
const recalls = new Map<number, MemoryRecallTelemetry[]>();

function evictOldest<T>(map: Map<number, T>): void {
    while (map.size > MEMORY_RUN_TELEMETRY_MAX_RUNS) {
        const oldest = map.keys().next();
        if (oldest.done === true) return;
        map.delete(oldest.value);
    }
}

function formationEntry(sourceRunId: number): FormationTelemetryEntry {
    const existing = formation.get(sourceRunId);
    if (existing !== undefined) return existing;
    const created: FormationTelemetryEntry = {admission: null, phases: []};
    formation.set(sourceRunId, created);
    evictOldest(formation);
    return created;
}

function freezeTarget(value: MemoryRecallTargetRef): MemoryRecallTargetRef {
    return Object.freeze({entity: value.entity, id: value.id});
}

function freezeTargets(
    values: readonly MemoryRecallTargetRef[],
): readonly MemoryRecallTargetRef[] {
    return Object.freeze(values.map(freezeTarget));
}

export function recordMemoryFormationAdmission(
    sourceRunId: number,
    value: MemoryFormationAdmissionTelemetry,
): void {
    const entry = formationEntry(sourceRunId);
    entry.admission = Object.freeze({
        status: value.status,
        reason: value.reason,
        recordedAt: value.recordedAt,
        availableAt: value.availableAt,
    });
}

export function recordMemoryFormationPhase(
    sourceRunId: number,
    value: MemoryFormationPhaseTelemetry,
): void {
    const entry = formationEntry(sourceRunId);
    if (entry.phases.length >= MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN) return;
    entry.phases.push(Object.freeze({
        phase: value.phase,
        provider: value.provider,
        model: value.model,
        tokens: Object.freeze({
            input: value.tokens.input,
            cachedInput: value.tokens.cachedInput,
            output: value.tokens.output,
        }),
        tokenUsageComplete: value.tokenUsageComplete,
        modelCallCount: value.modelCallCount,
        modelCallCountComplete: value.modelCallCountComplete,
        repairCount: value.repairCount,
        durationMs: value.durationMs,
    }));
}

export function recordMemoryRecall(
    runId: number,
    value: Omit<MemoryRecallTelemetry, 'callIndex'>,
): void {
    let entries = recalls.get(runId);
    if (entries === undefined) {
        entries = [];
        recalls.set(runId, entries);
        evictOldest(recalls);
    }
    if (entries.length >= MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN) return;
    entries.push(Object.freeze({
        callIndex: entries.length,
        targets: freezeTargets(value.targets),
        resolved: freezeTargets(value.resolved),
        missing: freezeTargets(value.missing),
        hits: freezeTargets(value.hits.slice(0, MEMORY_RECALL_TELEMETRY_MAX_HITS)),
        hitCount: value.hitCount,
        relationCount: value.relationCount,
        omitted: Object.freeze({
            hits: value.omitted.hits,
            relations: value.omitted.relations,
            contract: value.omitted.contract,
        }),
        bytes: Object.freeze({
            response: value.bytes.response,
            budget: value.bytes.budget,
        }),
    }));
}

export function readMemoryFormationTelemetry(sourceRunId: number): MemoryFormationTelemetry {
    const entry = formation.get(sourceRunId);
    if (entry === undefined) return Object.freeze({admission: null, phases: Object.freeze([])});
    return Object.freeze({
        admission: entry.admission,
        phases: Object.freeze([...entry.phases]),
    });
}

export function readMemoryRecallTelemetry(runId: number): readonly MemoryRecallTelemetry[] {
    const entries = recalls.get(runId);
    return Object.freeze(entries === undefined ? [] : [...entries]);
}

export function resetMemoryRunTelemetry(): void {
    formation.clear();
    recalls.clear();
}

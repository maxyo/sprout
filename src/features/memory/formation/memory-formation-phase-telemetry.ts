import {z} from 'zod';
import {MemoryFormationValidationIssuesSchema} from './memory-formation-validation-issue';
import {
    MEMORY_FORMATION_JOB_KINDS,
    MEMORY_FORMATION_MAX_ATTEMPTS,
    type MemoryFormationJobKind,
    type MemoryFormationLease,
} from './memory-formation.contracts';

export const MEMORY_FORMATION_PHASE_TELEMETRY_VERSION = 1 as const;
export const MEMORY_FORMATION_PHASE_TELEMETRY_MAX_ENTRIES =
    MEMORY_FORMATION_MAX_ATTEMPTS * 2;
export const MEMORY_FORMATION_PHASE_TELEMETRY_MAX_BYTES = 16 * 1_024;

export const MEMORY_FORMATION_PHASES = [
    'extraction',
    'consolidation',
    'reconciliation',
] as const;

export class MemoryFormationPhaseTelemetryError extends Error {
    readonly code = 'memory_formation_phase_telemetry_invalid' as const;

    constructor(message: string) {
        super(message);
        this.name = 'MemoryFormationPhaseTelemetryError';
    }
}

const IdentifierSchema = z.string().trim().min(1).max(256);
const CounterSchema = z.number().int().min(0).max(1_000_000_000);
const RepairCountSchema = z.number().int().min(0).max(1);
const TokenCountSchema = CounterSchema.nullable();
const ErrorCodeSchema = z.string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const TimestampSchema = z.iso.datetime({offset: true});

const PhaseTokensSchema = z.strictObject({
    input: TokenCountSchema,
    cachedInput: TokenCountSchema,
    output: TokenCountSchema,
});

export const MemoryFormationPhaseTelemetrySchema = z.strictObject({
    jobId: z.uuid(),
    jobKind: z.enum(MEMORY_FORMATION_JOB_KINDS),
    attempt: z.number().int().positive().max(MEMORY_FORMATION_MAX_ATTEMPTS),
    leaseEpoch: z.number().int().positive(),
    phase: z.enum(MEMORY_FORMATION_PHASES),
    status: z.enum(['started', 'completed', 'failed']),
    provider: IdentifierSchema,
    model: IdentifierSchema,
    tokens: PhaseTokensSchema,
    tokenUsageComplete: z.boolean(),
    modelCallCount: CounterSchema,
    modelCallCountComplete: z.boolean(),
    repairCount: RepairCountSchema,
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
    durationMs: CounterSchema.nullable(),
    errorCode: ErrorCodeSchema.nullable(),
    validationIssues: MemoryFormationValidationIssuesSchema.optional(),
}).superRefine((entry, context) => {
    if (entry.status !== 'failed' && entry.validationIssues !== undefined) {
        context.addIssue({code: 'custom', path: ['validationIssues'], message: 'Only failed phases may contain validation issues.'});
    }
    const primaryPhase = entry.jobKind === 'turn' ? 'extraction' : 'consolidation';
    if (entry.phase !== primaryPhase && entry.phase !== 'reconciliation') {
        context.addIssue({
            code: 'custom',
            path: ['phase'],
            message: `Phase ${entry.phase} is invalid for ${entry.jobKind} jobs.`,
        });
    }
    if (entry.tokenUsageComplete && Object.values(entry.tokens).some((value) => value === null)) {
        context.addIssue({
            code: 'custom',
            path: ['tokens'],
            message: 'Complete token usage cannot contain null counts.',
        });
    }
    if (entry.status === 'started') {
        if (
            entry.finishedAt !== null
            || entry.durationMs !== null
            || entry.errorCode !== null
            || entry.tokenUsageComplete
            || entry.modelCallCount !== 0
            || entry.modelCallCountComplete
            || entry.repairCount !== 0
            || Object.values(entry.tokens).some((value) => value !== null)
        ) {
            context.addIssue({
                code: 'custom',
                message: 'A started phase cannot contain settlement data.',
            });
        }
        return;
    }
    refineTerminalDispatchAudit(entry, context);
    if (entry.finishedAt === null || entry.durationMs === null) {
        context.addIssue({
            code: 'custom',
            message: 'A settled phase requires a finish time and duration.',
        });
    }
    if (entry.status === 'completed' && entry.errorCode !== null) {
        context.addIssue({
            code: 'custom',
            path: ['errorCode'],
            message: 'A completed phase cannot contain an error code.',
        });
    }
    if (entry.status === 'failed' && entry.errorCode === null) {
        context.addIssue({
            code: 'custom',
            path: ['errorCode'],
            message: 'A failed phase requires an error code.',
        });
    }
});

export type MemoryFormationPhaseTelemetry = z.infer<
    typeof MemoryFormationPhaseTelemetrySchema
>;
export type MemoryFormationPhase = MemoryFormationPhaseTelemetry['phase'];

export const MemoryFormationPhaseAuditSchema = z.strictObject({
    version: z.literal(MEMORY_FORMATION_PHASE_TELEMETRY_VERSION),
    complete: z.boolean(),
    truncated: z.boolean(),
    phases: z.array(MemoryFormationPhaseTelemetrySchema)
        .max(MEMORY_FORMATION_PHASE_TELEMETRY_MAX_ENTRIES),
}).superRefine((audit, context) => {
    const keys = new Set<string>();
    for (const [index, phase] of audit.phases.entries()) {
        const key = phaseKey(phase);
        if (keys.has(key)) {
            context.addIssue({
                code: 'custom',
                path: ['phases', index],
                message: 'Formation phase identity must be unique within a job audit.',
            });
        }
        keys.add(key);
    }
    if (audit.truncated && audit.complete) {
        context.addIssue({
            code: 'custom',
            path: ['complete'],
            message: 'A truncated formation phase audit cannot be complete.',
        });
    }
});

export type MemoryFormationPhaseAudit = z.infer<typeof MemoryFormationPhaseAuditSchema>;

export const MemoryFormationPhaseStartInputSchema = z.strictObject({
    phase: z.enum(MEMORY_FORMATION_PHASES),
    provider: IdentifierSchema,
    model: IdentifierSchema,
});

export type MemoryFormationPhaseStartInput = z.infer<
    typeof MemoryFormationPhaseStartInputSchema
>;

export const MemoryFormationPhaseSettlementInputSchema = z.strictObject({
    phase: z.enum(MEMORY_FORMATION_PHASES),
    status: z.enum(['completed', 'failed']),
    tokens: PhaseTokensSchema,
    tokenUsageComplete: z.boolean(),
    modelCallCount: CounterSchema,
    modelCallCountComplete: z.boolean(),
    repairCount: RepairCountSchema,
    errorCode: ErrorCodeSchema.nullable(),
    validationIssues: MemoryFormationValidationIssuesSchema.optional(),
}).superRefine((settlement, context) => {
    if (settlement.status !== 'failed' && settlement.validationIssues !== undefined) {
        context.addIssue({code: 'custom', path: ['validationIssues'], message: 'Only failed phases may contain validation issues.'});
    }
    if (settlement.status === 'completed' && settlement.errorCode !== null) {
        context.addIssue({
            code: 'custom',
            path: ['errorCode'],
            message: 'A completed phase cannot contain an error code.',
        });
    }
    if (settlement.status === 'failed' && settlement.errorCode === null) {
        context.addIssue({
            code: 'custom',
            path: ['errorCode'],
            message: 'A failed phase requires an error code.',
        });
    }
    if (
        settlement.tokenUsageComplete
        && Object.values(settlement.tokens).some((value) => value === null)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['tokens'],
            message: 'Complete token usage cannot contain null counts.',
        });
    }
    refineTerminalDispatchAudit(settlement, context);
});

export type MemoryFormationPhaseSettlementInput = z.infer<
    typeof MemoryFormationPhaseSettlementInputSchema
>;

export function emptyMemoryFormationPhaseAudit(): MemoryFormationPhaseAudit {
    return Object.freeze({
        version: MEMORY_FORMATION_PHASE_TELEMETRY_VERSION,
        complete: true,
        truncated: false,
        phases: [],
    });
}

export function parseMemoryFormationPhaseAudit(
    serialized: string | null,
    expected?: Readonly<{jobId: string; jobKind: MemoryFormationJobKind}>,
): MemoryFormationPhaseAudit | null {
    if (serialized === null) return null;
    if (Buffer.byteLength(serialized, 'utf8') > MEMORY_FORMATION_PHASE_TELEMETRY_MAX_BYTES) {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase telemetry exceeds its storage bound.',
        );
    }
    let audit: MemoryFormationPhaseAudit;
    try {
        audit = MemoryFormationPhaseAuditSchema.parse(JSON.parse(serialized) as unknown);
    } catch {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase telemetry could not be decoded.',
        );
    }
    if (
        expected !== undefined
        && audit.phases.some((phase) =>
            phase.jobId !== expected.jobId || phase.jobKind !== expected.jobKind)
    ) {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase telemetry belongs to another job.',
        );
    }
    return audit;
}

export function serializeMemoryFormationPhaseAudit(
    audit: MemoryFormationPhaseAudit,
): string {
    let serialized: string;
    try {
        serialized = JSON.stringify(MemoryFormationPhaseAuditSchema.parse(audit));
    } catch {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase telemetry could not be encoded.',
        );
    }
    if (Buffer.byteLength(serialized, 'utf8') > MEMORY_FORMATION_PHASE_TELEMETRY_MAX_BYTES) {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase telemetry exceeds its storage bound.',
        );
    }
    return serialized;
}

export function startMemoryFormationPhase(
    persisted: MemoryFormationPhaseAudit | null,
    jobKind: MemoryFormationJobKind,
    lease: MemoryFormationLease,
    input: MemoryFormationPhaseStartInput,
    now: Date,
): MemoryFormationPhaseAudit {
    const parsedInput = MemoryFormationPhaseStartInputSchema.parse(input);
    const audit = persisted ?? {
        version: MEMORY_FORMATION_PHASE_TELEMETRY_VERSION,
        complete: false,
        truncated: false,
        phases: [],
    };
    const entry = MemoryFormationPhaseTelemetrySchema.parse({
        jobId: lease.jobId,
        jobKind,
        attempt: lease.attempt,
        leaseEpoch: lease.leaseEpoch,
        phase: parsedInput.phase,
        status: 'started',
        provider: parsedInput.provider,
        model: parsedInput.model,
        tokens: {input: null, cachedInput: null, output: null},
        tokenUsageComplete: false,
        modelCallCount: 0,
        modelCallCountComplete: false,
        repairCount: 0,
        startedAt: now.toISOString(),
        finishedAt: null,
        durationMs: null,
        errorCode: null,
    });
    if (audit.phases.some((phase) => phaseKey(phase) === phaseKey(entry))) {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase is already recorded for this lease.',
        );
    }
    return appendPhase(audit, entry);
}

export function settleMemoryFormationPhase(
    audit: MemoryFormationPhaseAudit,
    jobKind: MemoryFormationJobKind,
    lease: MemoryFormationLease,
    input: MemoryFormationPhaseSettlementInput,
    now: Date,
): MemoryFormationPhaseAudit {
    const parsedInput = MemoryFormationPhaseSettlementInputSchema.parse(input);
    const index = audit.phases.findIndex((phase) =>
        phase.jobId === lease.jobId
        && phase.jobKind === jobKind
        && phase.attempt === lease.attempt
        && phase.leaseEpoch === lease.leaseEpoch
        && phase.phase === parsedInput.phase
    );
    if (index < 0 || audit.phases[index]?.status !== 'started') {
        throw new MemoryFormationPhaseTelemetryError(
            'Memory formation phase has no matching started record.',
        );
    }
    const started = audit.phases[index];
    const finishedAt = now.toISOString();
    const settled = MemoryFormationPhaseTelemetrySchema.parse({
        ...started,
        ...parsedInput,
        finishedAt,
        durationMs: Math.max(0, now.getTime() - Date.parse(started.startedAt)),
    });
    const phases = [...audit.phases];
    phases[index] = settled;
    return boundPhaseDiagnostics(MemoryFormationPhaseAuditSchema.parse({...audit, phases}));
}

export function failStartedMemoryFormationPhases(
    audit: MemoryFormationPhaseAudit | null,
    input: Readonly<{
        attempt: number;
        leaseEpoch: number;
        errorCode: string;
        now: Date;
    }>,
): MemoryFormationPhaseAudit | null {
    if (audit === null) return null;
    const errorCode = safeMemoryFormationPhaseErrorCode(input.errorCode);
    const phases = audit.phases.map((phase) => {
        if (
            phase.status !== 'started'
            || phase.attempt !== input.attempt
            || phase.leaseEpoch !== input.leaseEpoch
        ) {
            return phase;
        }
        return MemoryFormationPhaseTelemetrySchema.parse({
            ...phase,
            status: 'failed',
            finishedAt: input.now.toISOString(),
            durationMs: Math.max(0, input.now.getTime() - Date.parse(phase.startedAt)),
            errorCode,
        });
    });
    return boundPhaseDiagnostics(MemoryFormationPhaseAuditSchema.parse({...audit, phases}));
}

export function hasRequiredSettledMemoryFormationPhases(
    audit: MemoryFormationPhaseAudit | null,
    jobKind: MemoryFormationJobKind,
    attempt: number,
    leaseEpoch?: number,
): boolean {
    if (audit === null) return false;
    const required: readonly MemoryFormationPhase[] = [
        jobKind === 'turn' ? 'extraction' : 'consolidation',
        'reconciliation',
    ];
    const completedEpochs = new Set(audit.phases
        .filter((phase) =>
            phase.attempt === attempt
            && phase.status === 'completed'
            && (leaseEpoch === undefined || phase.leaseEpoch === leaseEpoch)
            && phase.phase === required[0]
        )
        .map((phase) => phase.leaseEpoch));
    return audit.phases.some((phase) =>
        phase.attempt === attempt
        && phase.status === 'completed'
        && phase.phase === required[1]
        && completedEpochs.has(phase.leaseEpoch)
        && (leaseEpoch === undefined || phase.leaseEpoch === leaseEpoch)
    );
}

export function hasRequiredShadowMemoryFormationPhase(
    audit: MemoryFormationPhaseAudit | null,
    jobKind: MemoryFormationJobKind,
    lease: MemoryFormationLease,
): boolean {
    const required = jobKind === 'turn' ? 'extraction' : 'consolidation';
    return audit?.phases.some((phase) =>
        phase.jobId === lease.jobId
        && phase.jobKind === jobKind
        && phase.attempt === lease.attempt
        && phase.leaseEpoch === lease.leaseEpoch
        && phase.phase === required
        && phase.status === 'completed'
    ) ?? false;
}

export function safeMemoryFormationPhaseErrorCode(error: unknown): string {
    let candidate = 'memory_formation_error';
    if (typeof error === 'string') {
        candidate = error;
    } else if (typeof error === 'object' && error !== null && 'code' in error) {
        candidate = String(error.code);
    } else if (error instanceof Error) {
        candidate = error.name;
    }
    const safe = candidate.trim()
        .replace(/[^A-Za-z0-9._:-]+/gu, '_')
        .replace(/^[^A-Za-z0-9]+/u, '')
        .slice(0, 128);
    return safe.length > 0 ? safe : 'memory_formation_error';
}

function appendPhase(
    audit: MemoryFormationPhaseAudit,
    phase: MemoryFormationPhaseTelemetry,
): MemoryFormationPhaseAudit {
    const phases = [...audit.phases, phase];
    if (phases.length <= MEMORY_FORMATION_PHASE_TELEMETRY_MAX_ENTRIES) {
        return boundPhaseDiagnostics(MemoryFormationPhaseAuditSchema.parse({...audit, phases}));
    }
    return boundPhaseDiagnostics(MemoryFormationPhaseAuditSchema.parse({
        ...audit,
        complete: false,
        truncated: true,
        phases: phases.slice(-MEMORY_FORMATION_PHASE_TELEMETRY_MAX_ENTRIES),
    }));
}

function boundPhaseDiagnostics(audit: MemoryFormationPhaseAudit): MemoryFormationPhaseAudit {
    let result = audit;
    for (let index = 0; index < result.phases.length; index += 1) {
        if (Buffer.byteLength(JSON.stringify(result)) <= MEMORY_FORMATION_PHASE_TELEMETRY_MAX_BYTES) break;
        if (result.phases[index].validationIssues === undefined) continue;
        const {validationIssues: _issues, ...withoutIssues} = result.phases[index];
        result = {...result, complete: false, truncated: true,
            phases: result.phases.map((phase, position) => position === index ? withoutIssues : phase)};
    }
    return MemoryFormationPhaseAuditSchema.parse(result);
}

function phaseKey(
    phase: Pick<
        MemoryFormationPhaseTelemetry,
        'jobId' | 'attempt' | 'leaseEpoch' | 'phase'
    >,
): string {
    return [phase.jobId, phase.attempt, phase.leaseEpoch, phase.phase].join('\u0000');
}

function refineTerminalDispatchAudit(
    value: Readonly<{
        phase: MemoryFormationPhase;
        status: 'started' | 'completed' | 'failed';
        tokens: Readonly<{input: number | null; cachedInput: number | null; output: number | null}>;
        tokenUsageComplete: boolean;
        modelCallCount: number;
        modelCallCountComplete: boolean;
    }>,
    context: z.RefinementCtx,
): void {
    if (
        value.modelCallCountComplete
        && value.modelCallCount === 0
        && (
            !value.tokenUsageComplete
            || Object.values(value.tokens).some((tokens) => tokens !== 0)
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['modelCallCount'],
            message: 'An exact zero-call phase requires exact complete zero tokens.',
        });
    }
    if (
        value.status === 'completed'
        && value.phase !== 'reconciliation'
        && value.modelCallCountComplete
        && value.modelCallCount === 0
    ) {
        context.addIssue({
            code: 'custom',
            path: ['modelCallCount'],
            message: 'A completed curator phase requires a physical model dispatch.',
        });
    }
}

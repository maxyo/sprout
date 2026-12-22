import {Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {channel} from 'node:diagnostics_channel';
import {z} from 'zod';
import {AGENT_RUNTIME_DIAGNOSTICS_CHANNEL, AgentRuntimeDiagnosticEventSchema,
    type AgentRuntimeDiagnosticEvent} from '../platform/diagnostics/agent-runtime-diagnostics';

export const MAX_RUNTIME_DIAGNOSTIC_EVENTS = 512;
export const MAX_RUNTIME_DIAGNOSTIC_BYTES = 512 * 1024;
export const EvalRuntimeDiagnosticsSnapshotSchema = z.object({
    captureEnabled: z.literal(true),
    totalEvents: z.number().int().nonnegative(),
    truncated: z.boolean(),
    events: z.array(AgentRuntimeDiagnosticEventSchema).max(MAX_RUNTIME_DIAGNOSTIC_EVENTS),
}).strict();
export type EvalRuntimeDiagnosticsSnapshot = z.infer<typeof EvalRuntimeDiagnosticsSnapshotSchema>;

@Injectable()
export class EvalRuntimeDiagnosticsService implements OnModuleInit, OnModuleDestroy {
    private readonly events: Array<{event: AgentRuntimeDiagnosticEvent; bytes: number}> = [];
    private readonly totals = new Map<number, number>();
    private bytes = 0;
    private discarded = false;
    private readonly receive = (value: unknown): void => {
        const parsed = AgentRuntimeDiagnosticEventSchema.safeParse(value);
        if (!parsed.success || parsed.data.runId === null) return;
        const event = parsed.data;
        const runId = event.runId;
        if (runId === null) return;
        this.totals.set(runId, (this.totals.get(runId) ?? 0) + 1);
        if (this.totals.size > 256) {
            const oldest = this.totals.keys().next().value;
            if (oldest !== undefined) this.totals.delete(oldest);
            this.discarded = true;
        }
        const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
        this.events.push({event, bytes});
        this.bytes += bytes;
        while (this.events.length > MAX_RUNTIME_DIAGNOSTIC_EVENTS
            || this.bytes > MAX_RUNTIME_DIAGNOSTIC_BYTES) {
            const removed = this.events.shift();
            if (removed !== undefined) this.bytes -= removed.bytes;
            this.discarded = true;
        }
    };

    onModuleInit(): void {
        channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL).subscribe(this.receive);
    }

    onModuleDestroy(): void {
        channel(AGENT_RUNTIME_DIAGNOSTICS_CHANNEL).unsubscribe(this.receive);
    }

    snapshot(runId: number): EvalRuntimeDiagnosticsSnapshot {
        const events = this.events.filter(({event}) => event.runId === runId).map(({event}) => event);
        const totalEvents = this.totals.get(runId);
        return EvalRuntimeDiagnosticsSnapshotSchema.parse({captureEnabled: true,
            totalEvents: totalEvents ?? events.length,
            truncated: totalEvents === undefined ? this.discarded : totalEvents > events.length,
            events});
    }
}

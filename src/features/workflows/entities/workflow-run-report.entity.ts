import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';
import type {WorkflowRunStatus} from './workflow-run.entity';

export type WorkflowRunReportState = 'active' | 'settled' | 'failed' | 'unsupported';
export type WorkflowRunReportTransportMode = 'legacy_message' | 'slack_stream';

/**
 * Publication bookkeeping for one live workflow run report.
 *
 * Exists only for runs launched with `realtimeReport`, which is what makes the report cheap for
 * everyone else: a run without a row costs a single indexed lookup per progress event.
 *
 * Holds no destination and no rendered content. The destination is reconstructed from the
 * `launch*` columns on `workflow_runs`, and the view is rebuilt from live state on every flush —
 * so this row can never become a stale second source of truth. The one thing it must persist is
 * `messageId`: it is what lets a restarted process keep updating the same Slack message or stream
 * instead of posting a new one.
 *
 * Kept out of `workflow_runs` on purpose: that row is written under `executionEpoch`/`leaseToken`
 * CAS on nearly every engine transition, and folding cosmetic bookkeeping into it would put the
 * reporter in contention with the engine's fences on SQLite.
 */
@Entity({name: 'workflow_run_reports'})
@Index('IDX_workflow_run_reports_pending', ['state', 'availableAt'])
@Check(
    'CHK_workflow_run_reports_state',
    `"state" IN ('active', 'settled', 'failed', 'unsupported')`,
)
@Check(
    'CHK_workflow_run_reports_transport_mode',
    `"transportMode" IN ('legacy_message', 'slack_stream')`,
)
@Check(
    'CHK_workflow_run_reports_settled_at',
    `("state" = 'active' AND "settledAt" IS NULL) OR ("state" <> 'active' AND "settledAt" IS NOT NULL)`,
)
@Check(
    'CHK_workflow_run_reports_render_digest',
    `"renderDigest" IS NULL OR "messageId" IS NOT NULL`,
)
@Check(
    'CHK_workflow_run_reports_counters',
    `"attempts" >= 0 AND "revision" >= 0 AND "observedCompletionSequence" >= 0`,
)
@Check(
    'CHK_workflow_run_reports_claim',
    `("claimToken" IS NULL AND "claimExpiresAt" IS NULL) OR ("claimToken" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)`,
)
export class WorkflowRunReportEntity {
    @PrimaryColumn({type: 'varchar'})
    workflowRunId!: string;

    @Column({type: 'varchar', default: 'active'})
    state!: WorkflowRunReportState;

    @Column({type: 'varchar', default: 'legacy_message'})
    transportMode!: WorkflowRunReportTransportMode;

    /** Channel message identifier (Slack `ts`). Null until the first successful post. */
    @Column({nullable: true, type: 'varchar'})
    messageId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    renderDigest!: string | null;

    @Column({type: 'integer', default: 0})
    revision!: number;

    @Column({nullable: true, type: 'varchar'})
    observedStatus!: WorkflowRunStatus | null;

    @Column({type: 'integer', default: 0})
    observedCompletionSequence!: number;

    @Column({nullable: true, type: 'datetime'})
    renderedAt!: Date | null;

    @Column({type: 'datetime'})
    availableAt!: Date;

    @Column({type: 'integer', default: 0})
    attempts!: number;

    @Column({nullable: true, type: 'varchar'})
    claimToken!: string | null;

    @Column({nullable: true, type: 'datetime'})
    claimExpiresAt!: Date | null;

    @Column({nullable: true, type: 'text'})
    lastError!: string | null;

    @Column({nullable: true, type: 'datetime'})
    settledAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

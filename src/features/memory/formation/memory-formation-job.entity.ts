import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';

export const MEMORY_FORMATION_JOB_STATUSES = [
    'queued',
    'deferred',
    'running',
    'completed',
    'failed',
] as const;

export type MemoryFormationJobStatus = typeof MEMORY_FORMATION_JOB_STATUSES[number];

@Entity({name: 'memory_formation_jobs'})
@Index(
    'UQ_memory_formation_jobs_observation_curator',
    ['observationKey', 'curatorVersion'],
    {unique: true},
)
@Index(
    'IDX_memory_formation_jobs_claim',
    ['status', 'availableAt', 'leaseExpiresAt'],
)
@Index('IDX_memory_formation_jobs_expires', ['expiresAt'])
@Index(
    'IDX_memory_formation_jobs_conversation',
    ['jobKind', 'conversationKey', 'createdAt', 'sourceRunId'],
)
@Index(
    'IDX_memory_formation_jobs_workflow_attempt',
    ['sourceWorkflowRunId', 'sourceWorkflowNodeId', 'sourceWorkflowStepAttemptId'],
)
@Check('CHK_memory_formation_jobs_source_run', '"sourceRunId" > 0')
@Check(
    'CHK_memory_formation_jobs_kind',
    '"jobKind" IN (\'turn\', \'consolidation\')',
)
@Check(
    'CHK_memory_formation_jobs_provider',
    '"sourceProvider" IN (\'openai\', \'anthropic\')',
)
@Check(
    'CHK_memory_formation_jobs_credential_source',
    '"credentialSource" IN (\'personal\', \'team\')',
)
@Check(
    'CHK_memory_formation_jobs_status',
    '"status" IN (\'queued\', \'deferred\', \'running\', \'completed\', \'failed\')',
)
@Check('CHK_memory_formation_jobs_attempts', '"attempts" BETWEEN 0 AND 5')
@Check('CHK_memory_formation_jobs_lease_epoch', '"leaseEpoch" >= 0')
@Check(
    'CHK_memory_formation_jobs_llm_parameters_json',
    '"sourceLlmParametersJson" IS NULL OR json_valid("sourceLlmParametersJson")',
)
@Check(
    'CHK_memory_formation_jobs_policy_json',
    'json_valid("formationPolicyJson") AND json_type("formationPolicyJson") = \'object\'',
)
@Check(
    'CHK_memory_formation_jobs_evidence_registry_json',
    '"evidenceRegistryJson" IS NULL OR json_valid("evidenceRegistryJson")',
)
@Check(
    'CHK_memory_formation_jobs_evidence_registry_present',
    '"evidenceRegistryJson" IS NOT NULL',
)
@Check(
    'CHK_memory_formation_jobs_source_material_present',
    '"status" IN (\'completed\', \'failed\') OR "sourceMaterialJson" IS NOT NULL',
)
@Check(
    'CHK_memory_formation_jobs_source_turn_jobs_json',
    'json_valid("sourceTurnJobIdsJson") AND json_type("sourceTurnJobIdsJson") = \'array\' AND '
    + '(("jobKind" = \'turn\' AND json_array_length("sourceTurnJobIdsJson") = 0) OR '
    + '("jobKind" = \'consolidation\' AND "conversationKey" IS NOT NULL '
    + 'AND json_array_length("sourceTurnJobIdsJson") BETWEEN 2 AND 32))',
)
@Check(
    'CHK_memory_formation_jobs_candidates_json',
    '"candidatesJson" IS NULL OR json_valid("candidatesJson")',
)
@Check(
    'CHK_memory_formation_jobs_decisions_json',
    '"decisionsJson" IS NULL OR json_valid("decisionsJson")',
)
@Check(
    'CHK_memory_formation_jobs_published_entries',
    '"publishedEntryCount" IS NULL OR "publishedEntryCount" >= 0',
)
@Check(
    'CHK_memory_formation_jobs_publication_plan_json',
    '"publicationPlanJson" IS NULL OR json_valid("publicationPlanJson")',
)
@Check(
    'CHK_memory_formation_jobs_publication_receipt_json',
    '"publicationReceiptJson" IS NULL OR json_valid("publicationReceiptJson")',
)
@Check(
    'CHK_memory_formation_jobs_publication_receipt_plan',
    '"publicationReceiptJson" IS NULL OR "publicationPlanJson" IS NOT NULL',
)
@Check(
    'CHK_memory_formation_jobs_phase_telemetry_json',
    '"phaseTelemetryJson" IS NULL OR CASE WHEN json_valid("phaseTelemetryJson") THEN COALESCE('
    + 'json_extract("phaseTelemetryJson", \'$.version\') = 1 '
    + 'AND json_type("phaseTelemetryJson", \'$.complete\') IN (\'true\', \'false\') '
    + 'AND json_type("phaseTelemetryJson", \'$.truncated\') IN (\'true\', \'false\') '
    + 'AND json_type("phaseTelemetryJson", \'$.phases\') = \'array\' '
    + 'AND json_array_length(json_extract("phaseTelemetryJson", \'$.phases\')) <= 10 '
    + 'AND length(CAST("phaseTelemetryJson" AS BLOB)) <= 16384, 0) ELSE 0 END',
)
@Check(
    'CHK_memory_formation_jobs_completed_publication',
    '"status" <> \'completed\' OR "publicationPlanJson" IS NULL '
    + 'OR ("publicationReceiptJson" IS NOT NULL '
    + 'AND "decisionsJson" IS NOT NULL AND "publishedEntryCount" IS NOT NULL)',
)
@Check(
    'CHK_memory_formation_jobs_running_lease',
    '(("status" = \'running\' AND "leaseOwnerId" IS NOT NULL '
    + 'AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL) '
    + 'OR ("status" <> \'running\' AND "leaseOwnerId" IS NULL '
    + 'AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL))',
)
@Check(
    'CHK_memory_formation_jobs_completed_candidates',
    '(("status" = \'completed\' AND "candidatesJson" IS NOT NULL '
    + 'AND "finishedAt" IS NOT NULL) '
    + 'OR ("status" <> \'completed\' AND "candidatesJson" IS NULL '
    + 'AND "decisionsJson" IS NULL AND "publishedEntryCount" IS NULL))',
)
@Check(
    'CHK_memory_formation_jobs_terminal_finished',
    '(("status" IN (\'completed\', \'failed\') AND "finishedAt" IS NOT NULL) '
    + 'OR ("status" IN (\'queued\', \'deferred\', \'running\') '
    + 'AND "finishedAt" IS NULL))',
)
export class MemoryFormationJobEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    jobKind!: 'turn' | 'consolidation';

    @Column({type: 'varchar'})
    observationKey!: string;

    @Column({type: 'varchar'})
    curatorVersion!: string;

    @Column({type: 'varchar'})
    extractionModel!: string;

    @Column({type: 'varchar'})
    reconcileModel!: string;

    @Column({type: 'integer'})
    sourceRunId!: number;

    @Column({type: 'varchar'})
    sourceAgentName!: string;

    @Column({type: 'text'})
    formationPolicyJson!: string;

    @Column({type: 'varchar'})
    teamId!: string;

    @Column({nullable: true, type: 'varchar'})
    conversationKey!: string | null;

    @Column({default: '[]', type: 'text'})
    sourceTurnJobIdsJson!: string;

    @Column({nullable: true, type: 'varchar'})
    sourceWorkflowRunId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    sourceWorkflowNodeId!: string | null;

    @Column({nullable: true, type: 'integer'})
    sourceWorkflowStepAttemptId!: number | null;

    @Column({nullable: true, type: 'text'})
    sourceMaterialJson!: string | null;

    @Column({nullable: true, type: 'text'})
    evidenceRegistryJson!: string | null;

    @Column({type: 'varchar'})
    sourceProvider!: string;

    @Column({type: 'varchar'})
    sourceModel!: string;

    @Column({nullable: true, type: 'varchar'})
    sourceReasoningEffort!: string | null;

    @Column({nullable: true, type: 'text'})
    sourceLlmParametersJson!: string | null;

    @Column({type: 'varchar'})
    requestingUserId!: string;

    @Column({type: 'varchar'})
    credentialOwnerUserId!: string;

    @Column({type: 'varchar'})
    credentialSource!: string;

    @Column({type: 'varchar'})
    memoryDefinitionDigest!: string;

    @Column({type: 'varchar'})
    status!: MemoryFormationJobStatus;

    @Column({type: 'datetime'})
    availableAt!: Date;

    @Column({default: 0, type: 'integer'})
    attempts!: number;

    @Column({default: 0, type: 'integer'})
    leaseEpoch!: number;

    @Column({nullable: true, type: 'varchar'})
    leaseOwnerId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    leaseToken!: string | null;

    @Column({nullable: true, type: 'datetime'})
    leaseExpiresAt!: Date | null;

    @Column({nullable: true, type: 'text'})
    candidatesJson!: string | null;

    @Column({nullable: true, type: 'text'})
    decisionsJson!: string | null;

    @Column({nullable: true, type: 'integer'})
    publishedEntryCount!: number | null;

    @Column({nullable: true, type: 'text'})
    publicationPlanJson!: string | null;

    @Column({nullable: true, type: 'text'})
    publicationReceiptJson!: string | null;

    @Column({nullable: true, type: 'text'})
    phaseTelemetryJson!: string | null;

    @Column({nullable: true, type: 'varchar'})
    errorCode!: string | null;

    @Column({nullable: true, type: 'text'})
    errorMessage!: string | null;

    @Column({nullable: true, type: 'datetime'})
    errorAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    startedAt!: Date | null;

    @Column({nullable: true, type: 'datetime'})
    finishedAt!: Date | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

import {Check, Column, CreateDateColumn, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'llm_continuations'})
@Index('IDX_llm_continuations_agent_scope_usage', ['agentName', 'scopeId', 'provider', 'usage'])
@Index('IDX_llm_continuations_authority_lookup', [
    'agentName',
    'scopeId',
    'provider',
    'usage',
    'principalUserId',
    'credentialOwnerUserId',
    'teamId',
    'credentialSource',
    'createdAt',
])
@Index('IDX_llm_continuations_parent', ['parentId'])
@Index('IDX_llm_continuations_expires', ['expiresAt'])
@Check('CHK_llm_continuations_parent', '"parentId" IS NULL OR "parentId" <> "id"')
@Check(
    'CHK_llm_continuations_usage',
    '"usage" IN (\'interactive\', \'workflow\', \'formation_seed\', \'formation_attempt\')',
)
@Check('CHK_llm_continuations_provider', '"provider" IN (\'claude\', \'codex\')')
@Check(
    'CHK_llm_continuations_credential_source',
    '"credentialSource" IS NULL OR "credentialSource" IN (\'personal\', \'team\')',
)
@Check('CHK_llm_continuations_runtime_mode', '"runtimeMode" IN (\'api\', \'cli\')')
@Check(
    'CHK_llm_continuations_state_kind',
    '"stateKind" IN (\'openai_responses_input\', \'anthropic_messages\', \'executor_state\')',
)
export class LlmContinuationEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({nullable: true, type: 'varchar'})
    parentId!: string | null;

    @Column({type: 'varchar'})
    usage!: string;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    model!: string;

    @Column({type: 'varchar'})
    runtimeMode!: string;

    @Column({nullable: true, type: 'varchar'})
    principalUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    credentialOwnerUserId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    teamId!: string | null;

    @Column({type: 'varchar'})
    credentialFingerprint!: string;

    @Column({nullable: true, type: 'varchar'})
    bindingDigest!: string | null;

    @Column({type: 'varchar'})
    compatibilityDigest!: string;

    @Column({type: 'varchar'})
    agentName!: string;

    @Column({nullable: true, type: 'varchar'})
    scopeId!: string | null;

    @Column({nullable: true, type: 'varchar'})
    credentialSource!: string | null;

    @Column({type: 'varchar'})
    stateKind!: string;

    @Column({type: 'text'})
    stateJson!: string;

    @Column({type: 'varchar'})
    stateDigest!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @Column({type: 'datetime'})
    expiresAt!: Date;
}

@Entity({name: 'llm_continuation_revocations'})
@Index('IDX_llm_continuation_revocations_revoked', ['revokedAt'])
export class LlmContinuationRevocationEntity {
    @PrimaryColumn({type: 'varchar'})
    continuationId!: string;

    @CreateDateColumn({type: 'datetime'})
    revokedAt!: Date;
}

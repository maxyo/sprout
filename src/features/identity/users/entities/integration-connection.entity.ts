import {
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';

export type IntegrationConnectionOwnerKind = 'user' | 'team';
export type IntegrationConnectionState = 'enabled' | 'disabled' | 'unavailable';

@Entity({name: 'integration_connections'})
@Index('UQ_integration_connections_ref', ['connectionRef'], {unique: true})
@Index(
    'UQ_integration_connections_scope_alias',
    ['ownerKind', 'ownerId', 'provider', 'normalizedAlias'],
    {unique: true},
)
@Index(
    'UQ_integration_connections_scope_idempotency',
    ['ownerKind', 'ownerId', 'provider', 'idempotencyKey'],
    {unique: true},
)
@Index(
    'IDX_integration_connections_active_scope_provider',
    ['ownerKind', 'ownerId', 'provider'],
)
export class IntegrationConnectionEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    connectionRef!: string;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar', update: false})
    packageName!: string;

    @Column({type: 'varchar', update: false})
    packageVersion!: string;

    @Column({type: 'integer', update: false})
    credentialSchemaVersion!: number;

    // Digest of the integration's config *schema*, not of the value this connection
    // holds: a new shape means reconnect, while editing the value is an ordinary
    // update of configCiphertext.
    @Column({type: 'varchar', update: false})
    configRevision!: string;

    @Column({type: 'text'})
    configCiphertext!: string;

    @Column({type: 'varchar'})
    ownerKind!: IntegrationConnectionOwnerKind;

    @Column({type: 'varchar'})
    ownerId!: string;

    @Column({type: 'varchar'})
    normalizedAlias!: string;

    @Column({type: 'varchar'})
    state!: IntegrationConnectionState;

    @Column({type: 'datetime'})
    stateChangedAt!: Date;

    @Column({type: 'text'})
    capabilitiesJson!: string;

    @Column({type: 'text'})
    grantsJson!: string;

    @Column({type: 'text'})
    credentialCiphertext!: string;

    @Column({type: 'varchar'})
    idempotencyKey!: string;

    @Column({type: 'varchar'})
    requestFingerprint!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

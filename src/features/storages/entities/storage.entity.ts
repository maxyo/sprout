import {
    Column,
    Check,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';
import type {
    StorageOwner,
    StorageStatus,
} from '../contracts/storage.contracts';

@Entity({name: 'storages'})
@Check('CHK_storages_terminal_retention', 'typeof("postTerminalRetentionMs") = \'integer\' AND "postTerminalRetentionMs" BETWEEN 0 AND 604800000')
@Index(
    'UQ_storages_active_owner_name',
    ['ownerKind', 'ownerId', 'normalizedName'],
    {unique: true, where: `"status" <> 'deleted'`},
)
@Index(
    'UQ_storages_backend_ref',
    ['backendRef'],
    {unique: true, where: `"backendRef" IS NOT NULL`},
)
@Index('IDX_storages_owner_name', ['ownerKind', 'ownerId', 'normalizedName'])
@Index('IDX_storages_status_updated_at', ['status', 'updatedAt'])
@Index('IDX_storages_created_at', ['createdAt'])
export class StorageEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    name!: string;

    @Column({type: 'varchar'})
    normalizedName!: string;

    @Column({type: 'text'})
    description!: string;

    @Column({type: 'varchar'})
    type!: 'docker';

    @Column({type: 'varchar'})
    ownerKind!: StorageOwner['kind'];

    @Column({type: 'varchar'})
    ownerId!: string;

    @Column({type: 'varchar'})
    creatorKind!: StorageOwner['kind'];

    @Column({type: 'varchar'})
    creatorId!: string;

    @Column({type: 'text'})
    aclJson!: string;

    @Column({type: 'varchar'})
    status!: StorageStatus;

    @Column({type: 'varchar', nullable: true})
    backendRef!: string | null;

    @Column({type: 'varchar'})
    backendDriver!: string;

    @Column({type: 'varchar'})
    backendConfigDigest!: string;

    @Column({type: 'varchar', nullable: true})
    lastOperation!: string | null;

    @Column({type: 'text', nullable: true})
    lastError!: string | null;

    @Column({type: 'text', nullable: true})
    checkoutMetadataJson!: string | null;

    @Column({type: 'integer', default: 0})
    postTerminalRetentionMs!: number;

    @Column({type: 'datetime', nullable: true})
    lastUsedAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    deletionRequestedAt!: Date | null;

    @Column({type: 'datetime', nullable: true})
    deletedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

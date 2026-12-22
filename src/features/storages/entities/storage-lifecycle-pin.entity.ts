import {Column, CreateDateColumn, Entity, Index, PrimaryColumn} from 'typeorm';
import type {StorageAccessMode} from '../contracts/storage.contracts';

@Entity({name: 'storage_lifecycle_pins'})
@Index('IDX_storage_lifecycle_pins_storage_active', ['storageId', 'releasedAt', 'expiresAt'])
@Index('IDX_storage_lifecycle_pins_consumer', ['consumerId'])
export class StorageLifecyclePinEntity {
    @PrimaryColumn({type: 'varchar'})
    id!: string;

    @Column({type: 'varchar'})
    storageId!: string;

    @Column({type: 'varchar'})
    consumerId!: string;

    @Column({type: 'varchar'})
    access!: StorageAccessMode;

    @CreateDateColumn({type: 'datetime'})
    acquiredAt!: Date;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @Column({type: 'datetime', nullable: true})
    releasedAt!: Date | null;
}

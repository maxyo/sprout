import {Column, CreateDateColumn, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'user_identities'})
@Index('IDX_user_identities_user', ['userId'])
export class UserIdentityEntity {
    @PrimaryColumn({type: 'varchar'})
    channel!: string;

    @PrimaryColumn({type: 'varchar'})
    externalId!: string;

    @Column({type: 'varchar'})
    userId!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}

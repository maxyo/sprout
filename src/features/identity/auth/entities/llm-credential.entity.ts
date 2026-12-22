import {Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn} from 'typeorm';

@Entity({name: 'oauth_credentials'})
export class LlmCredentialEntity {
    @PrimaryColumn()
    provider!: string;

    @PrimaryColumn({type: 'varchar'})
    userId!: string;

    @Column({type: 'varchar'})
    accessToken!: string;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

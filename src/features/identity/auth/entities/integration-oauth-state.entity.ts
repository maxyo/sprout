import {Column, CreateDateColumn, Entity, PrimaryColumn} from 'typeorm';

@Entity({name: 'integration_oauth_states'})
export class IntegrationOAuthStateEntity {
    @PrimaryColumn({type: 'varchar'})
    state!: string;

    @Column({type: 'varchar'})
    userId!: string;

    @Column({type: 'varchar'})
    provider!: string;

    @Column({type: 'varchar'})
    signature!: string;

    // The setup wizard collects the integration config before the redirect, so the
    // callback can only exchange the code if the config survives the round trip.
    @Column({type: 'text'})
    configJson!: string;

    @Column({type: 'text', nullable: true})
    targetJson!: string | null;

    @Column({type: 'datetime'})
    expiresAt!: Date;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;
}

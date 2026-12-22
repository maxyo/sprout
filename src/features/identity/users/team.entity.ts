import {Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn} from 'typeorm';

@Entity({name: 'teams'})
export class TeamEntity {
    @PrimaryColumn({type: 'varchar'})
    teamId!: string;

    @Column({type: 'varchar'})
    name!: string;

    @Column({type: 'text', default: '{}' })
    settingsJson!: string;

    @Column({type: 'integer', default: 1})
    revision!: number;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

import {Column, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'team_audit_events'})
@Index('IDX_team_audit_team_created', ['teamId', 'createdAt'])
export class TeamAuditEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) actorUserId!: string;
    @Column({type: 'varchar'}) teamId!: string;
    @Column({type: 'varchar'}) operation!: string;
    @Column({type: 'varchar'}) targetId!: string;
    @Column({type: 'integer'}) revision!: number;
    @Column({type: 'text'}) changedFieldsJson!: string;
    @Column({type: 'datetime'}) createdAt!: Date;
}

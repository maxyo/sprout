import {Column, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'panel_workflow_drafts'})
export class PanelWorkflowDraftEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) teamId!: string;
    @Column({type: 'varchar'}) name!: string;
    @Column({type: 'text'}) yaml!: string;
    @Column({type: 'text'}) originJson!: string;
    @Column({type: 'integer'}) revision!: number;
    @Column({type: 'integer', nullable: true}) publishedVersion!: number | null;
    @Column({type: 'varchar'}) createdBy!: string;
    @Column({type: 'datetime'}) updatedAt!: Date;
}

@Entity({name: 'panel_workflow_versions'})
@Index('UQ_panel_workflow_version', ['workflowId', 'version'], {unique: true})
export class PanelWorkflowVersionEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) workflowId!: string;
    @Column({type: 'integer'}) version!: number;
    @Column({type: 'varchar'}) executionName!: string;
    @Column({type: 'text'}) yaml!: string;
    @Column({type: 'text'}) snapshotJson!: string;
    @Column({type: 'varchar'}) sourceDigest!: string;
    @Column({type: 'varchar'}) graphDigest!: string;
    @Column({type: 'varchar'}) createdBy!: string;
    @Column({type: 'datetime'}) createdAt!: Date;
}

@Entity({name: 'panel_edit_audit'})
export class PanelEditAuditEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) actorUserId!: string;
    @Column({type: 'varchar'}) teamId!: string;
    @Column({type: 'varchar'}) operation!: string;
    @Column({type: 'varchar'}) target!: string;
    @Column({type: 'varchar'}) inputDigest!: string;
    @Column({type: 'text', nullable: true}) detailsJson!: string | null;
    @Column({type: 'varchar'}) status!: string;
    @Column({type: 'datetime'}) createdAt!: Date;
    @Column({type: 'datetime', nullable: true}) completedAt!: Date | null;
}

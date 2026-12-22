import {Column, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'panel_git_mappings'})
export class PanelGitMappingEntity {
    @PrimaryColumn({type: 'varchar'}) teamId!: string;
    @PrimaryColumn({type: 'varchar'}) packageName!: string;
    @Column({type: 'integer'}) revision!: number;
    @Column({type: 'text'}) configJson!: string;
    @Column({type: 'varchar'}) updatedBy!: string;
    @Column({type: 'datetime'}) updatedAt!: Date;
}

@Entity({name: 'panel_git_publications'})
@Index('IDX_panel_git_publications_request', ['actorUserId', 'requestKey'], {unique: true})
@Index('IDX_panel_git_publications_draft', ['draftId', 'createdAt'])
export class PanelGitPublicationEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar'}) draftId!: string;
    @Column({type: 'varchar'}) teamId!: string;
    @Column({type: 'varchar'}) actorUserId!: string;
    @Column({type: 'varchar'}) requestKey!: string;
    @Column({type: 'varchar'}) inputDigest!: string;
    @Column({type: 'text'}) snapshotJson!: string;
    @Column({type: 'varchar'}) status!: string;
    @Column({type: 'varchar'}) branch!: string;
    @Column({type: 'varchar', nullable: true}) commitSha!: string | null;
    @Column({type: 'text', nullable: true}) mergeRequestUrl!: string | null;
    @Column({type: 'text', nullable: true}) error!: string | null;
    @Column({type: 'varchar', nullable: true}) leaseToken!: string | null;
    @Column({type: 'datetime', nullable: true}) leaseExpiresAt!: Date | null;
    @Column({type: 'datetime'}) createdAt!: Date;
    @Column({type: 'datetime'}) updatedAt!: Date;
}

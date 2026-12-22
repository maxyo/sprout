import {Column, Entity, Index, PrimaryColumn} from 'typeorm';

@Entity({name: 'panel_login_tokens'})
@Index('IDX_panel_login_tokens_expiry', ['expiresAt'])
export class PanelLoginTokenEntity {
    @PrimaryColumn({type: 'varchar'}) tokenHash!: string;
    @Column({type: 'varchar'}) userId!: string;
    @Column({type: 'text'}) destinationJson!: string;
    @Column({type: 'datetime'}) createdAt!: Date;
    @Column({type: 'datetime'}) expiresAt!: Date;
    @Column({type: 'datetime', nullable: true}) consumedAt!: Date | null;
}

@Entity({name: 'panel_sessions'})
@Index('IDX_panel_sessions_user', ['userId'])
@Index('IDX_panel_sessions_expiry', ['expiresAt'])
export class PanelSessionEntity {
    @PrimaryColumn({type: 'varchar'}) id!: string;
    @Column({type: 'varchar', unique: true}) tokenHash!: string;
    @Column({type: 'varchar'}) userId!: string;
    @Column({type: 'text'}) destinationJson!: string;
    @Column({type: 'varchar', default: 'magic_link'}) authMethod!: 'magic_link' | 'password';
    @Column({type: 'integer', nullable: true}) passwordRevision!: number | null;
    @Column({type: 'datetime'}) createdAt!: Date;
    @Column({type: 'datetime'}) expiresAt!: Date;
}

@Entity({name: 'panel_password_credentials'})
export class PanelPasswordCredentialEntity {
    @PrimaryColumn({type: 'varchar'}) userId!: string;
    @Column({type: 'varchar', unique: true}) username!: string;
    @Column({type: 'text'}) passwordHash!: string;
    @Column({type: 'integer'}) revision!: number;
    @Column({type: 'datetime'}) changedAt!: Date;
}

@Entity({name: 'panel_password_throttles'})
@Index('IDX_panel_password_throttles_expiry', ['expiresAt'])
export class PanelPasswordThrottleEntity {
    @PrimaryColumn({type: 'varchar'}) keyHash!: string;
    @Column({type: 'integer'}) attempts!: number;
    @Column({type: 'datetime'}) expiresAt!: Date;
}

@Entity({name: 'panel_verified_bot_contexts'})
export class PanelVerifiedBotContextEntity {
    @PrimaryColumn({type: 'varchar'}) userId!: string;
    @Column({type: 'text'}) destinationJson!: string;
    @Column({type: 'datetime'}) verifiedAt!: Date;
}

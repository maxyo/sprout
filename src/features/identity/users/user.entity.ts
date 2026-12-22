import {
    Check,
    Column,
    CreateDateColumn,
    Entity,
    JoinColumn,
    ManyToOne,
    PrimaryColumn,
    UpdateDateColumn,
} from 'typeorm';
import {TeamEntity} from './team.entity';

export type UserRole = 'admin' | 'owner' | 'user';

@Entity({name: 'users'})
@Check('CHK_users_role', `"role" IN ('admin', 'owner', 'user')`)
@Check(
    'CHK_users_timezone',
    '"timezone" IS NULL OR (length("timezone") BETWEEN 1 AND 128 AND "timezone" = trim("timezone"))',
)
export class UserEntity {
    @PrimaryColumn()
    userId!: string;

    @Column({type: 'varchar', default: 'user'})
    role!: UserRole;

    @Column({type: 'boolean', default: true})
    active!: boolean;

    @Column({type: 'integer', default: 1})
    revision!: number;

    @Column({nullable: true, type: 'varchar'})
    name!: string | null;

    @Column({nullable: true, type: 'varchar'})
    email!: string | null;

    @Column({length: 128, nullable: true, type: 'varchar'})
    timezone!: string | null;

    @Column({nullable: true, type: 'text'})
    customPrompt!: string | null;

    @Column({type: 'varchar'})
    teamId!: string;

    @ManyToOne(() => TeamEntity, {nullable: false, onDelete: 'RESTRICT'})
    @JoinColumn({name: 'teamId'})
    team!: TeamEntity;

    @Column({default: false, type: 'boolean'})
    shareLlmApiKey!: boolean;

    @Column({default: false, type: 'boolean'})
    useTeamLlmQuota!: boolean;

    @Column({nullable: true, type: 'datetime'})
    onboardingCompletedAt!: Date | null;

    @CreateDateColumn({type: 'datetime'})
    createdAt!: Date;

    @UpdateDateColumn({type: 'datetime'})
    updatedAt!: Date;
}

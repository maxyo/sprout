import {ForbiddenException, Injectable, NotFoundException} from '@nestjs/common';
import {DataSource, type EntityManager} from 'typeorm';
import {UserEntity} from './user.entity';
import {TeamEntity} from './team.entity';
import {UserRoleSchema} from './team-settings';

@Injectable()
export class TeamAccessService {
    constructor(private readonly dataSource: DataSource) {}

    async requireUser(userId: string, manager: EntityManager = this.dataSource.manager): Promise<UserEntity> {
        const user = await manager.getRepository(UserEntity).findOneBy({userId});
        if (user === null || !user.active || !UserRoleSchema.safeParse(user.role).success) {
            throw new ForbiddenException({code: 'membership_required', message: 'Active team membership is required.'});
        }
        return user;
    }

    async requireAdmin(userId: string, manager: EntityManager = this.dataSource.manager): Promise<UserEntity> {
        const user = await this.requireUser(userId, manager);
        if (user.role !== 'admin') throw new ForbiddenException({code: 'admin_required', message: 'Administrator access is required.'});
        return user;
    }

    async requireTeam(userId: string, teamId: string, mode: 'read' | 'manage' = 'read', manager: EntityManager = this.dataSource.manager): Promise<UserEntity> {
        const user = await this.requireUser(userId, manager);
        if (user.role !== 'admin' && (user.teamId !== teamId || (mode === 'manage' && user.role !== 'owner'))) {
            throw new ForbiddenException({code: 'team_access_denied', message: 'Access to this team is not permitted.'});
        }
        if (!(await manager.getRepository(TeamEntity).existsBy({teamId}))) {
            throw new NotFoundException({code: 'team_not_found', message: 'Team not found.'});
        }
        return user;
    }
}

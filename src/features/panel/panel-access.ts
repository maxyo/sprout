import {ForbiddenException} from '@nestjs/common';
import type {PanelPrincipal} from './auth/panel-auth.service';

export function assertPanelTeamAccess(principal: PanelPrincipal, teamId: string, manage = false): void {
    if (principal.user.role === 'admin') return;
    if (principal.teamId !== teamId || (manage && principal.user.role !== 'owner')) {
        throw new ForbiddenException({code: 'team_access_denied', message: 'Нет доступа к этой команде.'});
    }
}

export function scopePanelQuery<T extends {teamId?: string}>(principal: PanelPrincipal, query: T): T {
    if (query.teamId !== undefined) assertPanelTeamAccess(principal, query.teamId);
    return principal.user.role === 'admin' ? query : {...query, teamId: principal.teamId};
}

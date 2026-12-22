import type {UserEntity} from '../../identity/users/user.entity';
import type {WorkflowRunEntity} from '../entities/workflow-run.entity';

type RunAuthority = Pick<WorkflowRunEntity, 'scope' | 'direction' | 'ownerUserId' | 'createdByUserId'>
    & Partial<Pick<WorkflowRunEntity, 'attributionTeamId'>>;

export function workflowRunTeamId(run: Pick<RunAuthority, 'direction' | 'attributionTeamId'>): string | null {
    return run.attributionTeamId ?? run.direction ?? null;
}

export function canReadWorkflowRun(user: UserEntity, run: RunAuthority): boolean {
    if (!user.active) return false;
    if (user.role === 'admin') return true;
    if (run.scope === 'personal' && (run.createdByUserId === user.userId || run.ownerUserId === user.userId)) return true;
    return workflowRunTeamId(run) === user.teamId;
}

export function canManageWorkflowRun(user: UserEntity, run: RunAuthority): boolean {
    return canReadWorkflowRun(user, run)
        && (user.role === 'admin' || run.createdByUserId === user.userId || run.ownerUserId === user.userId);
}

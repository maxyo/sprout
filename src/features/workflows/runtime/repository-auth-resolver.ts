import type {InvocationAttribution} from '../../integrations/audit/integration-invocation-context';
import type {SproutRepositoryAuthResult} from '@sprout/sdk';

import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../engine/action-admission';

export const REPOSITORY_AUTH_RESOLVER = Symbol('REPOSITORY_AUTH_RESOLVER');

export type RepositoryAuthResolutionRequest = Readonly<{
    binding: WorkflowEngineIntegrationCredentialBinding;
    callerUserId: string;
    workflowName: string;
    repositoryUrl: string;
    purpose?: 'read' | 'commit';
    signal: AbortSignal;
    attribution?: InvocationAttribution;
}>;

export interface RepositoryAuthResolver {
    resolveRepositoryAuth(
        request: RepositoryAuthResolutionRequest,
    ): Promise<SproutRepositoryAuthResult>;
}

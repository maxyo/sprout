import {AsyncLocalStorage} from 'node:async_hooks';
import type {IntegrationProviderId} from '@sprout/sdk';

import type {WorkflowCredentialSelection} from './team-credential.types';
import type {ResolvedIntegrationCredentialBinding} from './integration-credential.service';

/**
 * A resolved credential plus the opaque binding ref its workflow launch admitted.
 * The ref cannot be recomputed from the credential alone: its digest also covers
 * the workflow alias the connection was bound to, which the resolved credential
 * does not carry. Callers that hold the engine binding attach both values here so
 * every surface hands a package the one ref admission will accept.
 */
export type BoundIntegrationCredential = ResolvedIntegrationCredentialBinding & {
    readonly admittedBindingRef?: string;
    readonly admittedWorkflowAlias?: string;
};

export type BoundIntegrationCredentials = ReadonlyMap<
    IntegrationProviderId,
    BoundIntegrationCredential
>;

export type UserContext = {
    userId: string | null;
    credentials?: WorkflowCredentialSelection;
    workflowName?: string | null;
    boundIntegrationCredentials?: BoundIntegrationCredentials;
};

const storage = new AsyncLocalStorage<UserContext>();

export const userContext = {
    run<T>(context: UserContext, fn: () => T | Promise<T>): T | Promise<T> {
        return storage.run(context, fn);
    },
    get(): UserContext | null {
        return storage.getStore() ?? null;
    },
    userId(): string | null {
        return storage.getStore()?.userId ?? null;
    },
};

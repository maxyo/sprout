import {defineContract, z} from '@sprout/sdk/package';
import {ScmWorkspacePlanSchema} from './schema-primitives';

export const SCM_WORKSPACE_NAME = 'scm-workspace';

/**
 * The workspace plan of a flow whose agents mount the checkout by name.
 *
 * An agent mount resolves a storage by name and nothing else, so the name a
 * workflow gives its workspace and the name its agent YAML mounts have to agree
 * exactly. Pinning the name to a literal here makes a disagreement fail while
 * the catalog is built, instead of when an agent starts and finds no such mount
 * — which for `review` surfaces inside the `audit` child, far from the cause.
 */
export const ScmMountedWorkspacePlanSchema = defineContract(
    'sprout://contracts/scm-mounted-workspace-plan',
    ScmWorkspacePlanSchema.safeExtend({
        name: z.literal(SCM_WORKSPACE_NAME),
    }).strict(),
);

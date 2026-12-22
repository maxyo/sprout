import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {stableSha256} from '../../domain/review-hashing';
import {
    DevelopmentObservationOutputSchema,
    DevelopmentTargetInputSchema,
    RepositoryRevisionObservationOutputSchema,
    RepositoryRevisionTargetInputSchema,
} from '../../contracts/schema-develop';
import {
    RepositoryCheckoutSpecSchema,
    type InvocationContext,
} from '../../contracts/schema-primitives';
import {SCM_WORKSPACE_NAME} from '../../contracts/schema-workspace';
import {GitLabApiService} from './gitlab-api.service';

@Injectable()
export class GitLabDevelopmentService {
    constructor(private readonly api: GitLabApiService) {}

    /**
     * Resolves the exact base the implementation will branch from, plus any
     * change request that already exists for that branch. When the feature
     * branch is absent the head equals the base, which is what
     * `storage.checkout` needs to create it from the base ref.
     */
    async observeDevelopmentTarget(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<z.infer<typeof DevelopmentObservationOutputSchema>> {
        const input = DevelopmentTargetInputSchema.parse(rawInput);
        const {client, connection} = this.api.forInvocation(context);
        const repository = await client.repository(input.repository);
        const targetBranch = input.baseRef ?? repository.default_branch;
        if (input.branchName === targetBranch) {
            throw new SproutWorkflowFailureError(
                `Development branch "${input.branchName}" must differ from target branch "${targetBranch}".`,
                {
                    kind: 'assertion',
                    code: 'development_branch_matches_target',
                    retryable: false,
                    sideEffectState: 'none',
                },
            );
        }

        const [targetBranches, featureBranches] = await Promise.all([
            client.branches(input.repository, {search: targetBranch, perPage: 100}),
            client.branches(input.repository, {search: input.branchName, perPage: 100}),
        ]);
        const target = targetBranches.find(({name}) => name === targetBranch);
        if (target === undefined) {
            throw new TypeError(
                `Repository "${input.repository}" has no branch "${targetBranch}".`,
            );
        }
        const feature = featureBranches.find(({name}) => name === input.branchName);

        const openChanges = await client.searchMergeRequests(input.repository, {
            sourceBranch: input.branchName,
            baseBranch: targetBranch,
            state: 'open',
            perPage: 20,
        });
        const existing = openChanges.find((change) =>
            change.source_branch === input.branchName
            && change.target_branch === targetBranch);

        const observation = {
            repository: input.repository,
            repositoryExternalId: String(repository.id),
            repositoryPath: repository.path_with_namespace,
            defaultBranch: repository.default_branch,
            targetBranch,
            baseSha: target.commit.id,
            branchName: input.branchName,
            branchExists: feature !== undefined,
            headSha: feature?.commit.id ?? target.commit.id,
            existingPullRequest: existing === undefined
                ? null
                : {
                    pullRequestNumber: existing.iid,
                    title: existing.title,
                    state: existing.state,
                    draft: existing.draft ?? existing.work_in_progress ?? false,
                    webUrl: existing.web_url,
                    headSha: existing.sha ?? null,
                },
        };

        return DevelopmentObservationOutputSchema.parse({
            observation,
            changeKey: stableSha256({
                provider: 'gitlab',
                repository: repository.path_with_namespace,
                targetBranch,
                branchName: input.branchName,
            }),
            checkoutSpec: RepositoryCheckoutSpecSchema.parse({
                repository: {
                    provider: 'gitlab',
                    externalId: String(repository.id),
                    path: client.repositoryPath(input.repository),
                },
                repositoryUrl: client.repositoryUrl(input.repository),
                base: {ref: targetBranch, sha: observation.baseSha},
                head: {ref: input.branchName, sha: observation.headSha},
                connectionBindingRef: connection.ref,
            }),
            workspacePlan: {
                name: SCM_WORKSPACE_NAME,
                description: 'Writable SCM development checkout.',
                type: 'docker',
                owner: {kind: 'workflow'},
                path: '.',
            },
        });
    }

    /**
     * Resolves one exact repository revision for a read-only checkout. Planning
     * and research read a repository without ever writing to it, so there is no
     * development branch to name: the observed branch is the base ref itself,
     * its head is the base commit, and a read owns no change request.
     */
    async observeRepositoryRevision(
        rawInput: unknown,
        context: InvocationContext,
    ): Promise<z.infer<typeof RepositoryRevisionObservationOutputSchema>> {
        const input = RepositoryRevisionTargetInputSchema.parse(rawInput);
        const {client, connection} = this.api.forInvocation(context);
        const repository = await client.repository(input.repository);
        const readRef = input.baseRef ?? repository.default_branch;
        const branches = await client.branches(input.repository, {
            search: readRef,
            perPage: 100,
        });
        const branch = branches.find(({name}) => name === readRef);
        if (branch === undefined) {
            throw new SproutWorkflowFailureError(
                `Repository "${input.repository}" has no branch "${readRef}".`,
                {
                    kind: 'assertion',
                    code: 'repository_read_ref_missing',
                    retryable: false,
                    sideEffectState: 'none',
                },
            );
        }

        const revision = {ref: readRef, sha: branch.commit.id};

        return RepositoryRevisionObservationOutputSchema.parse({
            observation: {
                repository: input.repository,
                repositoryExternalId: String(repository.id),
                repositoryPath: repository.path_with_namespace,
                defaultBranch: repository.default_branch,
                targetBranch: readRef,
                baseSha: revision.sha,
                branchName: readRef,
                branchExists: true,
                headSha: revision.sha,
                existingPullRequest: null,
            },
            revisionKey: stableSha256({
                provider: 'gitlab',
                repository: repository.path_with_namespace,
                readRef,
            }),
            checkoutSpec: RepositoryCheckoutSpecSchema.parse({
                repository: {
                    provider: 'gitlab',
                    externalId: String(repository.id),
                    path: client.repositoryPath(input.repository),
                },
                repositoryUrl: client.repositoryUrl(input.repository),
                base: revision,
                head: revision,
                connectionBindingRef: connection.ref,
            }),
        });
    }
}

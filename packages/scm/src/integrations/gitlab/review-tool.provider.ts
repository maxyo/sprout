import {Injectable} from '@nestjs/common';
import {Tool, type SproutToolContext} from '@sprout/sdk';
import {GITLAB_DESCRIPTOR_BINDING} from './binding';
import {GitLabDevelopmentService} from './development';
import {
    DevelopmentObservationOutputSchema,
    DevelopmentTargetInputSchema,
    RepositoryRevisionObservationOutputSchema,
    RepositoryRevisionTargetInputSchema,
} from '../../contracts';

@Injectable()
export class GitLabReviewToolProvider {
    constructor(
        private readonly development: GitLabDevelopmentService,
    ) {}

    @Tool({
        name: 'observe_development_target',
        description: 'Read the exact GitLab development target, branch, and checkout state.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        ...GITLAB_DESCRIPTOR_BINDING,
        input: DevelopmentTargetInputSchema,
        output: DevelopmentObservationOutputSchema,
    })
    observeDevelopmentTarget(input: unknown, context: SproutToolContext) {
        return this.development.observeDevelopmentTarget(input, context);
    }

    @Tool({
        name: 'observe_repository_revision',
        description:
            'Read the exact GitLab revision one base ref points at, for a read-only checkout.',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        ...GITLAB_DESCRIPTOR_BINDING,
        input: RepositoryRevisionTargetInputSchema,
        output: RepositoryRevisionObservationOutputSchema,
    })
    observeRepositoryRevision(input: unknown, context: SproutToolContext) {
        return this.development.observeRepositoryRevision(input, context);
    }

}

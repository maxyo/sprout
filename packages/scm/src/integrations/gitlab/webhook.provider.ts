import {Injectable} from '@nestjs/common';
import {
    Trigger,
    Webhook,
    z,
} from '@sprout/sdk/package';
import {WebhookContext} from '../../contracts/schema-primitives';
import {
    GitLabWebhookService,
    NormalizedGitLabEventSchema,
} from './webhook';

@Injectable()
export class GitLabWebhookProvider {
    constructor(private readonly webhook: GitLabWebhookService) {}

    @Webhook({
        id: 'gitlab.webhook.events',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema,
    })
    verifyAndNormalizeWebhook(
        request: Readonly<{
            headers: Readonly<
                Record<string, string | readonly string[] | undefined>
            >;
            body: Uint8Array;
        }>,
        context: WebhookContext,
    ) {
        return this.webhook.verifyAndNormalize(request, context);
    }

    @Trigger({
        id: 'scm.merge_request.created',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.merge_request.created'),
        }).strict(),
    })
    mergeRequestCreated(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.merge_request.updated',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.merge_request.updated'),
        }).strict(),
    })
    mergeRequestUpdated(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.merge_request.merged',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.merge_request.merged'),
        }).strict(),
    })
    mergeRequestMerged(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.pipeline.finished',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.pipeline.finished'),
        }).strict(),
    })
    pipelineFinished(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.pipeline.failed',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.pipeline.failed'),
        }).strict(),
    })
    pipelineFailed(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.branch.pushed',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.branch.pushed'),
        }).strict(),
    })
    branchPushed(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.tag.pushed',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.tag.pushed'),
        }).strict(),
    })
    tagPushed(event: z.infer<typeof NormalizedGitLabEventSchema>): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.commit.pushed',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.commit.pushed'),
        }).strict(),
    })
    commitPushed(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.review.requested',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.review.requested'),
        }).strict(),
    })
    reviewRequested(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }

    @Trigger({
        id: 'scm.review.commented',
        provider: 'gitlab',
        event: NormalizedGitLabEventSchema.extend({
            type: z.literal('scm.review.commented'),
        }).strict(),
    })
    reviewCommented(
        event: z.infer<typeof NormalizedGitLabEventSchema>,
    ): string {
        return event.eventId;
    }
}

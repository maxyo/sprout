import {Injectable} from '@nestjs/common';
import {UserService} from '../../identity/users/user.service';
import {
    WorkflowQuestionSetService,
    type WorkflowThreadReplyResult,
} from '../../workflows/engine/state/workflow-question-set.service';

const MAX_THREAD_REPLY_LENGTH = 40_000;

export type WorkflowThreadReplyInput = Readonly<{
    channel: 'slack' | 'telegram';
    channelId: string;
    threadId: string | null;
    externalUserId: string;
    externalMessageId: string;
    text: string;
}>;

export type WorkflowThreadReplyRoute =
    | Readonly<{routed: false; reason: 'empty' | 'command' | 'not_bound' | 'unknown_user' | 'not_responder'}>
    | Readonly<{routed: true; status: Exclude<WorkflowThreadReplyResult['status'], 'not_bound' | 'not_responder'>}>;

/**
 * Hands a plain message posted into a thread to the workflow dialog bound to
 * that thread. Channel adapters call it before their ordinary handling: a
 * routed message is the answer to a durable question, not a new assistant turn.
 * Commands (`$...`, `/...`) and messages from people outside the dialog's
 * responders are never taken.
 */
@Injectable()
export class WorkflowThreadReplyRouterService {
    public constructor(
        private readonly users: UserService,
        private readonly questionSets: WorkflowQuestionSetService,
    ) {}

    async tryRoute(input: WorkflowThreadReplyInput): Promise<WorkflowThreadReplyRoute> {
        const text = input.text.trim();
        if (text.length === 0) return {routed: false, reason: 'empty'};
        if (text.startsWith('$') || text.startsWith('/')) return {routed: false, reason: 'command'};
        const thread = {
            channel: input.channel,
            channelId: input.channelId,
            threadId: input.threadId ?? '',
        };
        if (!await this.questionSets.hasActiveThreadBinding(thread)) {
            return {routed: false, reason: 'not_bound'};
        }
        const user = await this.users.findByIdentity(input.channel, input.externalUserId);
        if (user === null || !user.active) return {routed: false, reason: 'unknown_user'};
        const result = await this.questionSets.submitThreadReply({
            thread,
            externalMessageId: input.externalMessageId,
            actorUserId: user.userId,
            text: text.slice(0, MAX_THREAD_REPLY_LENGTH),
        });
        if (result.status === 'not_bound' || result.status === 'not_responder') {
            return {routed: false, reason: result.status};
        }
        return {routed: true, status: result.status};
    }
}

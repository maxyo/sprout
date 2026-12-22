import {Injectable} from '@nestjs/common';
import {WorkflowInteractionService} from '../../core/workflow-interaction.service';
import type {ChatContext, OutgoingMessage} from '../../core/contracts/chat.types';

@Injectable()
export class TelegramWorkflowService {
    constructor(private readonly workflows: WorkflowInteractionService) {}

    list(userId: string): Promise<OutgoingMessage> {
        return this.workflows.list(userId);
    }

    run(userId: string, name: string, extra: string, chat?: ChatContext): Promise<OutgoingMessage> {
        return this.workflows.launch({
            userId,
            workflowName: name,
            rawInputs: extra,
            chat: chat ?? directTelegramChat(userId),
        });
    }

    status(userId: string, workflowRunId: string): Promise<OutgoingMessage> {
        return this.workflows.status(userId, workflowRunId);
    }

    cancel(userId: string, workflowRunId: string): Promise<OutgoingMessage> {
        return this.workflows.cancel(userId, workflowRunId);
    }

    finishDialog(userId: string, workflowRunId: string): Promise<string> {
        return this.workflows.finishDialog(userId, workflowRunId)
            .then((result) => result.ok ? result.message : result.error);
    }

    answer(
        userId: string,
        workflowRunId: string,
        questionSetId: string,
        questionSetRevision: string,
        questionId: string,
        rawResponse: string,
    ): Promise<OutgoingMessage> {
        return this.workflows.answer({
            userId,
            workflowRunId,
            questionSetId,
            questionSetRevision,
            questionId,
            rawResponse,
        });
    }
}

function directTelegramChat(userId: string): ChatContext {
    const externalUserId = userId.startsWith('telegram:') ? userId.slice('telegram:'.length) : userId;
    return {
        channel: 'telegram',
        channelId: externalUserId,
        threadId: null,
        externalUserId,
        userId,
        tenantId: null,
        isDirectMessage: true,
    };
}

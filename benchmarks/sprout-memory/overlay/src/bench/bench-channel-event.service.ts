import {Injectable, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {
    EvalConversationReplayRequestSchema,
    EvalConversationReplayService,
    type EvalConversationReplayResponse,
} from '../eval/eval-conversation-replay.service';
import type {BenchChannelCoordinates, BenchChannelEventRequest} from './bench-request-contracts';

/**
 * One replayed completed channel turn.
 *
 * The eval replay service accepts the validated channel coordinates and uses them for the
 * source registry, prompt context and completion observation. This endpoint remains a thin
 * benchmark transport; it does not pretend that an external Slack or Telegram API delivered
 * the message. Message edit and delete are out of scope (M20, withdrawn).
 */

export type BenchChannelEventResponse = EvalConversationReplayResponse & Readonly<{
    channel: Readonly<{
        kind: BenchChannelCoordinates['kind'];
        provider: BenchChannelCoordinates['provider'];
        channelId: string;
        threadId: string | null;
        /** True only because the replay service persisted these exact coordinates. */
        bound: boolean;
    }>;
}>;

@Injectable()
export class BenchChannelEventService implements OnModuleInit {
    private replay: EvalConversationReplayService | null = null;

    constructor(private readonly moduleRef: ModuleRef) {}

    onModuleInit(): void {
        // `EvalModule` exports nothing, so the already-constructed instance is fetched from
        // the injector rather than re-provided here.
        this.replay = this.moduleRef.get(EvalConversationReplayService, {strict: false});
    }

    async publish(request: BenchChannelEventRequest): Promise<BenchChannelEventResponse> {
        if (this.replay === null) throw new Error('Bench channel events are not initialized.');
        const parsed = EvalConversationReplayRequestSchema.parse({
            agentName: request.agentName,
            sourceType: 'sprout-memory',
            provider: request.provider,
            runtimeMode: 'configured',
            credentialKind: request.credentialKind,
            principal: request.principal,
            sessionKey: request.sessionKey,
            sourceSessionId: request.sourceSessionId,
            turnId: request.turnId,
            completion: {mode: 'importedAssistant'},
            channel: request.channel,
            ...(request.sourceContinuationId === undefined
                ? {}
                : {sourceContinuationId: request.sourceContinuationId}),
            ...(request.priorMessages === undefined ? {} : {
                priorMessages: request.priorMessages.map((message) => ({
                    messageId: message.id,
                    role: message.role,
                    ...(message.authorUserId === undefined
                        ? {}
                        : {authorUserId: message.authorUserId}),
                    content: message.content,
                    observedAt: message.observedAt,
                    sessionNumber: request.sessionNumber,
                    messageNumber: message.messageNumber,
                })),
            }),
            messages: request.messages.map((message) => ({
                messageId: message.id,
                role: message.role,
                ...(message.authorUserId === undefined ? {} : {authorUserId: message.authorUserId}),
                content: message.content,
                observedAt: message.observedAt,
                sessionNumber: request.sessionNumber,
                messageNumber: message.messageNumber,
            })),
        });
        const response = await this.replay.replay(parsed);
        return {
            ...response,
            channel: {
                kind: request.channel.kind,
                provider: request.channel.provider,
                channelId: request.channel.channelId,
                threadId: request.channel.threadId ?? null,
                bound: true,
            },
        };
    }
}

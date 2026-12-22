import {createHash} from 'node:crypto';
import type {LongMemEvalQuestion} from './contracts';
import {normalizeBenchmarkDate} from './prompts';

export type ReplaySourceMessage = {
    messageId: string;
    sourceSessionId: string;
    datasetSessionIndex: number;
    processedSessionIndex: number;
    messageIndex: number;
    turnId: string;
    role: 'user' | 'assistant';
    content: string;
    observedAt: string;
    hasAnswer: boolean;
};

export type ReplaySourceTurn = {
    turnId: string;
    sourceSessionId: string;
    datasetSessionIndex: number;
    processedSessionIndex: number;
    turnIndex: number;
    sessionKey: string;
    channel: {
        kind: 'dm';
        provider: 'slack';
        channelId: string;
    };
    observedAt: string;
    completionMode: 'importedAssistant' | 'generateAssistant';
    messages: ReplaySourceMessage[];
};

type ReplayTurnBatch = Readonly<{
    completionMode: ReplaySourceTurn['completionMode'];
    messages: Array<{
        message: LongMemEvalQuestion['haystack_sessions'][number][number];
        messageIndex: number;
    }>;
}>;

export function buildReplayTurns(question: LongMemEvalQuestion): ReplaySourceTurn[] {
    const sessions = question.haystack_sessions.map((messages, datasetSessionIndex) => {
        const sourceSessionId = question.haystack_session_ids[datasetSessionIndex];
        const sourceDate = question.haystack_dates[datasetSessionIndex];
        if (sourceSessionId === undefined || sourceDate === undefined) {
            throw new Error(`Missing source metadata for session ${datasetSessionIndex}`);
        }
        const observedAt = normalizeBenchmarkDate(sourceDate);
        if (observedAt === null) {
            throw new Error(`Invalid source date for session ${sourceSessionId}: ${sourceDate}`);
        }
        return {datasetSessionIndex, sourceSessionId, observedAt, messages};
    }).sort((left, right) => (
        left.observedAt.localeCompare(right.observedAt)
        || left.datasetSessionIndex - right.datasetSessionIndex
    ));

    return sessions.flatMap((session, processedSessionIndex) => {
        const batches = splitCompletedTurns(session.messages);
        return batches.map((batch, turnIndex): ReplaySourceTurn => {
            const turnId = `${question.question_id}:${session.sourceSessionId}:t${turnIndex}`;
            return {
                turnId,
                sourceSessionId: session.sourceSessionId,
                datasetSessionIndex: session.datasetSessionIndex,
                processedSessionIndex,
                turnIndex,
                sessionKey: `s${processedSessionIndex}`,
                channel: syntheticSlackDmChannel(
                    question.question_id,
                    session.sourceSessionId,
                    session.datasetSessionIndex,
                ),
                observedAt: session.observedAt,
                completionMode: batch.completionMode,
                messages: batch.messages.map(({message, messageIndex}) => ({
                    messageId: `${session.sourceSessionId}:m${messageIndex}`,
                    sourceSessionId: session.sourceSessionId,
                    datasetSessionIndex: session.datasetSessionIndex,
                    processedSessionIndex,
                    messageIndex,
                    turnId,
                    role: message.role,
                    content: message.content,
                    observedAt: session.observedAt,
                    hasAnswer: message.has_answer ?? false,
                })),
            };
        });
    });
}

function syntheticSlackDmChannel(
    questionId: string,
    sourceSessionId: string,
    datasetSessionIndex: number,
): ReplaySourceTurn['channel'] {
    const digest = createHash('sha256')
        .update(JSON.stringify([questionId, sourceSessionId, datasetSessionIndex]), 'utf8')
        .digest('hex')
        .slice(0, 29);
    return {kind: 'dm', provider: 'slack', channelId: `DLM${digest}`};
}

function splitCompletedTurns(
    messages: LongMemEvalQuestion['haystack_sessions'][number],
): ReplayTurnBatch[] {
    const turns: ReplayTurnBatch[] = [];
    let pending: Array<{
        message: LongMemEvalQuestion['haystack_sessions'][number][number];
        messageIndex: number;
    }> = [];
    for (const [messageIndex, message] of messages.entries()) {
        pending.push({message, messageIndex});
        if (message.role !== 'assistant') continue;
        turns.push({completionMode: 'importedAssistant', messages: pending});
        pending = [];
    }
    if (pending.length > 0) {
        turns.push({completionMode: 'generateAssistant', messages: pending});
    }
    return turns;
}

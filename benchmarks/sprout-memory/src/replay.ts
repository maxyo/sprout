import {z} from 'zod';
import {ReplayMessageSchema} from './contracts';

export type ReplayMessage = z.infer<typeof ReplayMessageSchema>;

type ReplayableMessage = Omit<ReplayMessage, 'role'> & Readonly<{
    role: 'user' | 'assistant';
}>;

export type ReplayTurnMessage = ReplayableMessage & Readonly<{
    sessionNumber: number;
    messageNumber: number;
}>;

export type ReplayTurn = Readonly<{
    turnId: string;
    session: string;
    sessionNumber: number;
    turnNumber: number;
    messages: readonly ReplayTurnMessage[];
}>;

/**
 * Reconstructs the completed turns represented by a fixture without flattening its
 * source messages. The first appearance of a session and turn defines processing
 * order; message coordinates stay monotonic inside each source session.
 */
export function buildReplayTurns(messages: readonly ReplayMessage[]): ReplayTurn[] {
    const sessionNumbers = new Map<string, number>();
    const messageNumbers = new Map<string, number>();
    const turns = new Map<string, {
        turnId: string;
        session: string;
        sessionNumber: number;
        turnNumber: number;
        messages: ReplayTurnMessage[];
    }>();

    for (const message of messages) {
        if (message.role === 'tool') {
            throw new Error(`Replay message ${message.id} uses the unsupported role "tool"`);
        }
        const sessionNumber = sessionNumbers.get(message.session)
            ?? registerSession(sessionNumbers, message.session);
        const messageNumber = (messageNumbers.get(message.session) ?? 0) + 1;
        messageNumbers.set(message.session, messageNumber);
        const key = JSON.stringify([message.session, message.turn]);
        const turn = turns.get(key) ?? registerTurn(turns, key, {
            turnId: `${message.session}:turn:${String(message.turn)}`,
            session: message.session,
            sessionNumber,
            turnNumber: message.turn,
            messages: [],
        });
        turn.messages.push({...message, role: message.role, sessionNumber, messageNumber});
    }

    const result = [...turns.values()];
    for (const turn of result) validateCompletedTurn(turn);
    validateSessionChannels(result);
    return result;
}

function registerSession(sessionNumbers: Map<string, number>, session: string): number {
    const number = sessionNumbers.size + 1;
    sessionNumbers.set(session, number);
    return number;
}

function registerTurn<T>(turns: Map<string, T>, key: string, turn: T): T {
    turns.set(key, turn);
    return turn;
}

function validateCompletedTurn(turn: ReplayTurn): void {
    const assistants = turn.messages.filter((message) => message.role === 'assistant');
    if (assistants.length !== 1) {
        throw new Error(`Replay turn ${turn.turnId} must contain exactly one assistant message`);
    }
    if (turn.messages.at(-1)?.role !== 'assistant') {
        throw new Error(`Replay turn ${turn.turnId} has a non-terminal assistant message`);
    }
    const channels = turn.messages.flatMap((message) =>
        message.channel === undefined ? [] : [JSON.stringify(message.channel)]);
    if (channels.length > 0 && channels.length !== turn.messages.length) {
        throw new Error(`Replay turn ${turn.turnId} mixes channel and non-channel messages`);
    }
    if (new Set(channels).size > 1) {
        throw new Error(`Replay turn ${turn.turnId} mixes different channel coordinates`);
    }
}

function validateSessionChannels(turns: readonly ReplayTurn[]): void {
    const channels = new Map<string, string>();
    for (const turn of turns) {
        const channel = turn.messages[0]?.channel;
        const address = channel === undefined ? 'none' : JSON.stringify(channel);
        const existing = channels.get(turn.session);
        if (existing !== undefined && existing !== address) {
            throw new Error(`Replay session ${turn.session} changes channel coordinates`);
        }
        channels.set(turn.session, address);
    }
}

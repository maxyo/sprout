import {createHash} from 'node:crypto';
import {z} from 'zod';

const ConversationCoordinatesSchema = z.strictObject({
    teamId: z.string().trim().min(1).max(256),
    agentName: z.string().trim().min(1).max(256),
    scopeSource: z.enum([
        'jira',
        'slack',
        'telegram',
        'mcp',
        'manual',
        'workflow',
        'schedule',
    ]),
    scopeId: z.string().trim().min(1).max(2_000),
});

const FormationJobIdSchema = z.uuid();

export type MemoryFormationConversationCoordinates = z.input<
    typeof ConversationCoordinatesSchema
>;

export function memoryFormationConversationKey(
    input: MemoryFormationConversationCoordinates,
): string {
    const parsed = ConversationCoordinatesSchema.parse(input);
    return sha256(JSON.stringify([
        parsed.teamId,
        parsed.agentName,
        parsed.scopeSource,
        parsed.scopeId,
    ]));
}

export function memoryFormationConsolidationObservationKey(
    conversationKey: string,
    sourceJobIds: readonly string[],
): string {
    const parsedConversationKey = z.string()
        .regex(/^sha256:[a-f0-9]{64}$/u)
        .parse(conversationKey);
    const parsedJobIds = z.array(FormationJobIdSchema).min(2).max(32).parse(sourceJobIds);
    const sourceDigest = sha256(parsedJobIds.join('\n'));
    return `consolidation:${parsedConversationKey}:${sourceDigest}`;
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

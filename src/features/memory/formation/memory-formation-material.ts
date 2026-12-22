import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {AgentRunCompletionTurn} from '../../agents/runtime/agent-run-completion';
import {
    MemoryEvidenceRefSchema,
    type MemoryEvidenceRegistry,
} from '../../../shared/contracts/memory-evidence';

export const MEMORY_FORMATION_MAX_MESSAGE_BYTES = 32 * 1_024;
export const MEMORY_FORMATION_MAX_SOURCE_BYTES = 64 * 1_024;

const MemoryFormationSourceMessageSchema = z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1),
    evidenceRefs: z.array(MemoryEvidenceRefSchema).max(65),
    truncated: z.boolean(),
    turnIndex: z.number().int().positive().max(32).optional(),
    observedAt: z.iso.datetime({offset: true}).optional(),
});

export const MemoryFormationSourceMaterialSchema = z.strictObject({
    version: z.literal(1),
    messages: z.array(MemoryFormationSourceMessageSchema).min(1).max(65),
    originalBytes: z.number().int().nonnegative(),
    storedBytes: z.number().int().nonnegative().max(MEMORY_FORMATION_MAX_SOURCE_BYTES),
    truncated: z.boolean(),
}).superRefine((material, context) => {
    const storedBytes = material.messages.reduce((total, message, index) => {
        const bytes = Buffer.byteLength(message.content, 'utf8');
        if (bytes > MEMORY_FORMATION_MAX_MESSAGE_BYTES) {
            context.addIssue({
                code: 'custom',
                path: ['messages', index, 'content'],
                message: 'Formation source message exceeds its byte budget.',
            });
        }
        return total + bytes;
    }, 0);
    if (storedBytes !== material.storedBytes) {
        context.addIssue({
            code: 'custom',
            path: ['storedBytes'],
            message: 'storedBytes does not match the role-preserving material.',
        });
    }
    if (material.originalBytes < storedBytes) {
        context.addIssue({
            code: 'custom',
            path: ['originalBytes'],
            message: 'originalBytes cannot be smaller than storedBytes.',
        });
    }
    if (material.truncated !== material.messages.some((message) => message.truncated)) {
        context.addIssue({
            code: 'custom',
            path: ['truncated'],
            message: 'Material truncation state does not match its messages.',
        });
    }
});

export type MemoryFormationSourceMaterial = z.infer<
    typeof MemoryFormationSourceMaterialSchema
>;

export type MemoryFormationSourceMessageInput = Readonly<{
    role: 'user' | 'assistant';
    content: string;
    evidenceRefs: readonly string[];
    truncated?: boolean;
    turnIndex?: number;
    observedAt?: string;
}>;

export function buildMemoryFormationSourceMaterial(
    turn: AgentRunCompletionTurn,
    registry?: MemoryEvidenceRegistry,
): MemoryFormationSourceMaterial | null {
    const inputs = [
        ...(turn.userMessages ?? [turn.userText]).map((content) => ({
            role: 'user' as const,
            content,
        })),
        {role: 'assistant' as const, content: turn.outputText},
    ].filter((message) => message.content.trim().length > 0);
    if (inputs.length === 0) return null;
    const originalBytes = inputs.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    const budgets = allocateMessageBudgets(inputs.map((message) => message.content));
    const evidence = new FormationMessageEvidenceCursor(registry, inputs);
    const messages = inputs.map((message, index) => {
        const bounded = truncateUtf8(message.content, budgets[index] ?? 0);
        const contentDigest = sha256(message.content);
        const evidenceRefs = evidence.take(message.role, contentDigest);
        return {
            role: message.role,
            content: bounded.value,
            evidenceRefs,
            truncated: bounded.truncated,
        };
    });
    const storedBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    return MemoryFormationSourceMaterialSchema.parse({
        version: 1,
        messages,
        originalBytes,
        storedBytes,
        truncated: messages.some((message) => message.truncated),
    });
}

export function buildBoundedMemoryFormationSourceMaterial(
    inputs: readonly MemoryFormationSourceMessageInput[],
): MemoryFormationSourceMaterial | null {
    const nonempty = inputs
        .filter((message) => message.content.trim().length > 0)
        .slice(0, 65);
    if (nonempty.length === 0) return null;
    const originalBytes = nonempty.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    const budgets = allocateMessageBudgets(nonempty.map((message) => message.content));
    const messages = nonempty.map((message, index) => {
        const bounded = truncateUtf8(message.content, budgets[index] ?? 0);
        return {
            role: message.role,
            content: bounded.value,
            evidenceRefs: [...message.evidenceRefs],
            truncated: message.truncated === true || bounded.truncated,
            ...(message.turnIndex === undefined ? {} : {turnIndex: message.turnIndex}),
            ...(message.observedAt === undefined ? {} : {observedAt: message.observedAt}),
        };
    });
    const storedBytes = messages.reduce(
        (total, message) => total + Buffer.byteLength(message.content, 'utf8'),
        0,
    );
    return MemoryFormationSourceMaterialSchema.parse({
        version: 1,
        messages,
        originalBytes,
        storedBytes,
        truncated: messages.some((message) => message.truncated),
    });
}

/**
 * A digest proves message contents, but it does not identify one occurrence of repeated text.
 * Consume matching registry entries in their source order so two identical messages retain
 * distinct mechanical provenance instead of both pointing at both source addresses.
 */
class FormationMessageEvidenceCursor {
    private readonly messageRefs = new Map<string, string[]>();
    private readonly offsets = new Map<string, number>();
    private readonly runRefs: string[];

    constructor(
        registry: MemoryEvidenceRegistry | undefined,
        inputs: readonly Readonly<{role: 'user' | 'assistant'; content: string}>[],
    ) {
        this.runRefs = registry?.entries.flatMap((entry) => (
            entry.kind === 'agent_run' ? [entry.ref] : []
        )) ?? [];
        const requested = new Map<string, number>();
        for (const input of inputs) {
            const key = evidenceKey(input.role, sha256(input.content));
            requested.set(key, (requested.get(key) ?? 0) + 1);
        }
        for (const entry of registry?.entries ?? []) {
            if (entry.kind !== 'message') continue;
            const key = evidenceKey(entry.role, entry.contentDigest);
            const refs = this.messageRefs.get(key) ?? [];
            refs.push(entry.ref);
            this.messageRefs.set(key, refs);
        }
        for (const [key, refs] of this.messageRefs) {
            this.messageRefs.set(key, refs.slice(-(requested.get(key) ?? 0)));
        }
    }

    take(role: 'user' | 'assistant', contentDigest: string): string[] {
        const key = evidenceKey(role, contentDigest);
        const refs = this.messageRefs.get(key) ?? [];
        const offset = this.offsets.get(key) ?? 0;
        this.offsets.set(key, offset + 1);
        const messageRef = refs.at(offset);
        return messageRef === undefined ? [...this.runRefs] : [messageRef, ...this.runRefs];
    }
}

function evidenceKey(role: 'user' | 'system' | 'assistant', contentDigest: string): string {
    return `${role}\u0000${contentDigest}`;
}

function allocateMessageBudgets(contents: readonly string[]): number[] {
    const desired = contents.map((content) => (
        Math.min(Buffer.byteLength(content, 'utf8'), MEMORY_FORMATION_MAX_MESSAGE_BYTES)
    ));
    const budgets = desired.map(() => 0);
    const pending = new Set(desired.map((_value, index) => index));
    let remaining = MEMORY_FORMATION_MAX_SOURCE_BYTES;

    while (pending.size > 0) {
        const fairShare = Math.floor(remaining / pending.size);
        const satisfied = [...pending].filter((index) => (desired[index] ?? 0) <= fairShare);
        if (satisfied.length === 0) {
            for (const index of pending) budgets[index] = fairShare;
            break;
        }
        for (const index of satisfied) {
            const budget = desired[index] ?? 0;
            budgets[index] = budget;
            remaining -= budget;
            pending.delete(index);
        }
    }
    return budgets;
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

export function serializeMemoryFormationSourceMaterial(
    material: MemoryFormationSourceMaterial,
): string {
    return JSON.stringify(MemoryFormationSourceMaterialSchema.parse(material));
}

export function parseMemoryFormationSourceMaterial(
    serialized: string,
): MemoryFormationSourceMaterial {
    return MemoryFormationSourceMaterialSchema.parse(JSON.parse(serialized) as unknown);
}

function truncateUtf8(value: string, maxBytes: number): Readonly<{
    value: string;
    truncated: boolean;
}> {
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
        return {value, truncated: false};
    }
    let bytes = 0;
    let output = '';
    for (const character of value) {
        const characterBytes = Buffer.byteLength(character, 'utf8');
        if (bytes + characterBytes > maxBytes) break;
        output += character;
        bytes += characterBytes;
    }
    return {value: output, truncated: true};
}

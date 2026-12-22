import {Injectable, Optional} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {InjectRepository} from '@nestjs/typeorm';
import type {McpToolContext} from '@sprout/sdk';
import {MoreThan, Not, type Repository} from 'typeorm';
import {z} from 'zod';
import {Tool, ToolGroup} from '../../mcp/tools/tool-group';
import {WorkflowCommunicationMessageEntity} from '../entities/workflow-communication-message.entity';

const MESSAGE_BODY_MAX_LENGTH = 8_000;
const MAX_READ_MESSAGES = 100;
const MAX_WAIT_MS = 60_000;
const WAIT_POLL_MS = 1_000;

const MessageCursorSchema = z.number().int().nonnegative().default(0);
const ReadMessagesInputSchema = z.object({
    room: z.string().trim().min(1).max(256),
    afterMessageId: MessageCursorSchema,
    limit: z.number().int().min(1).max(MAX_READ_MESSAGES).default(50),
    includeOwn: z.boolean().default(false),
}).strict();
const WaitForMessageInputSchema = ReadMessagesInputSchema.extend({
    timeoutMs: z.number().int().min(1).max(MAX_WAIT_MS).default(30_000),
}).strict();
const CommunicationMessageSchema = z.object({
    id: z.number().int().positive(),
    agent: z.string().min(1),
    message: z.string().max(MESSAGE_BODY_MAX_LENGTH),
    createdAt: z.iso.datetime(),
}).strict();
const SendMessageOutputSchema = z.object({
    message: CommunicationMessageSchema,
}).strict();
const ReadMessagesOutputSchema = z.object({
    messages: z.array(CommunicationMessageSchema).max(MAX_READ_MESSAGES),
    nextMessageId: z.number().int().nonnegative(),
}).strict();
const WaitForMessageOutputSchema = ReadMessagesOutputSchema.extend({
    status: z.enum(['messages', 'timeout']),
}).strict();

type CommunicationContext = Readonly<{
    workflowRunId: string;
    workflowName: string;
    stepId: string;
    room: string;
    agentName: string;
}>;

@ToolGroup()
@Injectable()
export class WorkflowCommunicationToolsGroup {
    constructor(
        @InjectRepository(WorkflowCommunicationMessageEntity)
        private readonly messages: Repository<WorkflowCommunicationMessageEntity>,
        @Optional() private readonly events?: EventEmitter2,
    ) {}

    @Tool({
        name: 'send_message',
        description: 'Send one message to the shared room granted to this workflow agent step.',
        input: z.object({
            room: z.string().trim().min(1).max(256),
            message: z.string().trim().min(1).max(MESSAGE_BODY_MAX_LENGTH),
        }).strict(),
        output: SendMessageOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        redaction: {input: ['message'], output: ['message.message']},
    })
    async sendMessage(
        input: {room: string; message: string},
        context: McpToolContext,
    ): Promise<z.infer<typeof SendMessageOutputSchema>> {
        const communication = requireCommunicationContext(context, input.room);
        const saved = await this.messages.save(this.messages.create({
            workflowRunId: communication.workflowRunId,
            workflowName: communication.workflowName,
            room: communication.room,
            senderAgent: communication.agentName,
            senderStepId: communication.stepId,
            body: input.message,
        }));
        this.events?.emit(roomEvent(communication), saved.id);
        return SendMessageOutputSchema.parse({message: this.snapshot(saved)});
    }

    @Tool({
        name: 'read_messages',
        description: 'Read messages after a durable cursor from the shared room granted to this workflow agent step.',
        input: ReadMessagesInputSchema,
        output: ReadMessagesOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        redaction: {output: ['messages.*.message']},
    })
    async readMessages(
        input: z.infer<typeof ReadMessagesInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof ReadMessagesOutputSchema>> {
        const communication = requireCommunicationContext(context, input.room);
        return this.read(communication, input);
    }

    @Tool({
        name: 'wait_for_message',
        description: 'Wait until another participant sends a message after the durable cursor, or until timeout.',
        input: WaitForMessageInputSchema,
        output: WaitForMessageOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        redaction: {output: ['messages.*.message']},
    })
    async waitForMessage(
        input: z.infer<typeof WaitForMessageInputSchema>,
        context: McpToolContext,
    ): Promise<z.infer<typeof WaitForMessageOutputSchema>> {
        const communication = requireCommunicationContext(context, input.room);
        const deadline = Date.now() + input.timeoutMs;
        let result = await this.read(communication, input);
        while (result.messages.length === 0) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
                return WaitForMessageOutputSchema.parse({...result, status: 'timeout'});
            }
            await waitForWake(
                this.events,
                roomEvent(communication),
                Math.min(remainingMs, WAIT_POLL_MS),
            );
            result = await this.read(communication, input);
        }
        return WaitForMessageOutputSchema.parse({...result, status: 'messages'});
    }

    private async read(
        communication: CommunicationContext,
        input: z.infer<typeof ReadMessagesInputSchema>,
    ): Promise<{
        messages: ReturnType<WorkflowCommunicationToolsGroup['snapshot']>[];
        nextMessageId: number;
    }> {
        const rows = await this.messages.find({
            where: {
                workflowRunId: communication.workflowRunId,
                room: communication.room,
                id: MoreThan(input.afterMessageId),
                ...(input.includeOwn ? {} : {
                    senderAgent: Not(communication.agentName),
                }),
            },
            order: {id: 'ASC'},
            take: input.limit,
        });
        return ReadMessagesOutputSchema.parse({
            messages: rows.map((row) => this.snapshot(row)),
            nextMessageId: rows.at(-1)?.id ?? input.afterMessageId,
        });
    }

    private snapshot(message: WorkflowCommunicationMessageEntity): Readonly<{
        id: number;
        agent: string;
        message: string;
        createdAt: string;
    }> {
        return {
            id: message.id,
            agent: message.senderAgent,
            message: message.body,
            createdAt: message.createdAt.toISOString(),
        };
    }
}

function requireCommunicationContext(
    context: McpToolContext,
    room: string,
): CommunicationContext {
    const workflow = context.workflowRun;
    const communication = workflow?.communication;
    if (
        workflow === undefined
        || communication === undefined
        || workflow.nodeId === undefined
        || context.origin?.kind !== 'agent'
        || !communication.rooms.includes(room)
    ) {
        throw new Error('Workflow communication is not granted to this agent step.');
    }
    return {
        workflowRunId: workflow.id,
        workflowName: workflow.workflowName,
        stepId: workflow.nodeId,
        room,
        agentName: context.origin.agentName,
    };
}

function roomEvent(context: Pick<CommunicationContext, 'workflowRunId' | 'room'>): string {
    return `workflow.communication.message.${context.workflowRunId}.${context.room}`;
}

async function waitForWake(
    events: EventEmitter2 | undefined,
    event: string,
    timeoutMs: number,
): Promise<void> {
    await new Promise<void>((resolve) => {
        const finish = (): void => {
            clearTimeout(timer);
            events?.off(event, finish);
            resolve();
        };
        events?.on(event, finish);
        const timer = setTimeout(finish, timeoutMs);
    });
}

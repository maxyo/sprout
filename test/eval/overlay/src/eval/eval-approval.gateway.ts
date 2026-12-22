import {randomUUID} from 'node:crypto';
import {Injectable, Logger, type OnApplicationBootstrap} from '@nestjs/common';
import {ChannelRegistryService} from '../features/channels/core/channel-registry.service';
import {z} from 'zod';
import type {
    ApprovalDecision,
    ApprovalGateway,
    ChatChannelClient,
    ChatContext,
    InteractionGateway,
} from '../features/channels/core/contracts/chat.types';

export type EvalApprovalStep = 'approve' | 'deny' | {comment: string};

export type EvalApprovalScript = {
    default: 'approve' | 'deny';
    sequence?: EvalApprovalStep[];
};

export const EvalApprovalScriptSchema = z.object({
    default: z.enum(['approve', 'deny']),
    sequence: z.array(z.union([
        z.enum(['approve', 'deny']),
        z.object({comment: z.string().min(1)}).strict(),
    ])).optional(),
}).strict();

@Injectable()
export class EvalApprovalScriptService {
    private readonly scripts = new Map<string, {script: EvalApprovalScript; cursor: number}>();

    register(script: EvalApprovalScript): string {
        const scriptId = randomUUID();
        this.scripts.set(scriptId, {script, cursor: 0});
        return scriptId;
    }

    consume(scriptId: string): ApprovalDecision {
        const state = this.scripts.get(scriptId);
        if (!state) return {action: 'denied'};
        const step = state.script.sequence?.[state.cursor];
        state.cursor += 1;
        const resolved = step ?? state.script.default;
        if (typeof resolved === 'object') {
            return {action: 'commented', comment: resolved.comment};
        }
        return resolved === 'approve' ? {action: 'approved'} : {action: 'denied'};
    }
}

@Injectable()
export class EvalApprovalGateway implements ApprovalGateway {
    private readonly logger = new Logger(EvalApprovalGateway.name);

    constructor(private readonly scripts: EvalApprovalScriptService) {}

    async requestApproval(params: {toolName: string; context: ChatContext}): Promise<ApprovalDecision> {
        const decision = this.scripts.consume(params.context.threadId ?? '');
        this.logger.log(`eval approval tool=${params.toolName} -> ${decision.action}`);
        return decision;
    }
}

const noopClient: ChatChannelClient = {
    async postReply() {
        return {messageId: null};
    },
    async postPrivate() {
        return {messageId: null};
    },
    async updateMessage() {},
    async resolveUserProfile() {
        return {};
    },
};

const noopInteraction: InteractionGateway = {
    async askChoice() {
        return null;
    },
    async askText() {
        return null;
    },
    async askForm() {
        return null;
    },
};

@Injectable()
export class EvalChannelBootstrap implements OnApplicationBootstrap {
    constructor(
        private readonly registry: ChannelRegistryService,
        private readonly approval: EvalApprovalGateway,
    ) {}

    onApplicationBootstrap(): void {
        this.registry.register({
            kind: 'telegram',
            client: noopClient,
            interaction: noopInteraction,
            approval: this.approval,
        });
    }
}

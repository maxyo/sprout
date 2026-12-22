import {Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {AppConfig} from '../../../../platform/config/app.config';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import {LlmContinuationStore} from './llm-continuation.store';
import {AgentConversationSessionService} from './agent-conversation-session.service';
import {LlmRawTraceEventService} from '../raw-trace/llm-raw-trace.service';

const CLEANUP_BATCH_SIZE = 100;
const MAX_BATCHES_PER_PASS = 4;
const RAW_TRACE_CLEANUP_BATCH_SIZE = 1_000;

@Injectable()
export class LlmContinuationCleanupService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(LlmContinuationCleanupService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        private readonly sessions: LlmContinuationStore,
        private readonly config: AppConfig,
        @Optional()
        private readonly agentConversations?: AgentConversationSessionService,
        @Optional()
        private readonly rawTraceEvents?: LlmRawTraceEventService,
    ) {}

    onModuleInit(): void {
        if (!this.config.historyCleanupEnabled) return;
        this.timer = setInterval(() => void this.runCleanup(), this.config.historyCleanupIntervalMs);
        this.timer.unref();
        void this.runCleanup();
    }

    onModuleDestroy(): void {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    async runCleanup(now = new Date()): Promise<number> {
        if (this.running) return 0;
        this.running = true;
        let removed = 0;
        try {
            if (this.agentConversations) {
                for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
                    const count = await this.agentConversations.cleanupExpired({
                        now,
                        limit: CLEANUP_BATCH_SIZE,
                    });
                    removed += count;
                    if (count < CLEANUP_BATCH_SIZE) break;
                }
            }
            for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
                const count = await this.sessions.cleanupUnavailable({
                    now,
                    limit: CLEANUP_BATCH_SIZE,
                });
                removed += count;
                if (count < CLEANUP_BATCH_SIZE) break;
            }
            if (this.rawTraceEvents) {
                const cutoff = new Date(now.getTime() - this.config.historyCleanupTtlMs);
                for (;;) {
                    const count = await this.rawTraceEvents.purgeBefore({
                        cutoff,
                        limit: RAW_TRACE_CLEANUP_BATCH_SIZE,
                    });
                    if (!Number.isInteger(count) || count < 0 || count > RAW_TRACE_CLEANUP_BATCH_SIZE) {
                        throw new Error(`Raw trace cleanup returned an invalid batch size: ${count}.`);
                    }
                    removed += count;
                    if (count < RAW_TRACE_CLEANUP_BATCH_SIZE) break;
                    await yieldToEventLoop();
                }
            }
            return removed;
        } catch (error) {
            this.logger.warn(`Failed to clean LLM history: ${toErrorMessage(error)}`);
            return removed;
        } finally {
            this.running = false;
        }
    }
}

function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

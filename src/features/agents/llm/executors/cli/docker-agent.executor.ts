import {Injectable} from '@nestjs/common';
import type {ProcessRunnerService} from '../../../../../platform/process-runner/process-runner.service';
import type {WorkerRuntimeConfig} from '../../../../../shared/contracts/app.types';
import type {LlmExecutor, LlmRunContext, LlmRunResult} from '../../contracts/executor.types';
import type {CliSessionArtifactsService} from '../../sessions/cli-session-artifacts.service';
import type {StorageService} from '../../../../storages';
import {CliAgentExecutor} from './base.executor';
import {parseClaudeStream, parseCodexStream, requireClaudeTerminalEnvelope} from './stream-parser';
import {CONTAINER_CLAUDE_PROJECTS_DIR, CONTAINER_CODEX_SESSIONS_DIR} from '../runtime/constants';
import type {CliExecutorAdapter, ParsedInvocationOutput} from '../runtime/types';
import type {LlmProvider} from '../../contracts/provider';
import type {AgentEgressRegistry} from '../runtime/egress/agent-egress.registry';
import type {AgentEgressBackend} from '../runtime/egress/egress-backend';
const CODEX_SESSION_PATTERN = /^session id: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/igm;
export type DockerAgentExecutorOptions = {
    timeoutMs: number;
    runtime: WorkerRuntimeConfig;
    processRunner: ProcessRunnerService;
    sessions: CliSessionArtifactsService;
    storages: StorageService;
    egressBackend?: AgentEgressBackend;
    egressRegistry?: AgentEgressRegistry;
};

@Injectable()
export class DockerAgentExecutorService implements LlmExecutor {
    private readonly executors: Record<LlmProvider, CliAgentExecutor>;

    constructor(options: DockerAgentExecutorOptions) {
        this.executors = {
            codex: this.createExecutor(options, 'codex'),
            claude: this.createExecutor(options, 'claude'),
        };
    }
    run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        const provider = context.provider;
        if (provider !== 'codex' && provider !== 'claude') throw new Error(`Unsupported agent provider "${provider ?? ''}"`);
        return this.executors[provider].run(prompt, context);
    }
    async shutdown(): Promise<void> {
        await Promise.all(Object.values(this.executors).map((executor) => executor.shutdown()));
    }

    private createExecutor(options: DockerAgentExecutorOptions, provider: LlmProvider): CliAgentExecutor {
        return new CliAgentExecutor({
            adapter: createAdapter(provider),
            timeoutMs: options.timeoutMs,
            runtime: options.runtime,
            processRunner: options.processRunner,
            sessionArtifacts: options.sessions,
            storageService: options.storages,
            ...(options.egressBackend ? {egressBackend: options.egressBackend} : {}),
            ...(options.egressRegistry ? {egressRegistry: options.egressRegistry} : {}),
        });
    }
}
function createAdapter(provider: LlmProvider): CliExecutorAdapter {
    if (provider === 'codex') {
        return {
            name: 'Codex',
            provider,
            sessionIdPattern: CODEX_SESSION_PATTERN,
            parseOutput(_mode, stdout): ParsedInvocationOutput {
                const parsed = parseCodexStream(stdout);
                return {output: parsed.finalText ?? stdout, sessionId: parsed.sessionId, tokenUsage: parsed.tokenUsage, events: parsed.events};
            },
            getDockerHomeMountTarget: () => ({providerName: provider, subdir: 'sessions', containerPath: CONTAINER_CODEX_SESSIONS_DIR}),
        };
    }
    return {
        name: 'Claude',
        provider,
        parseOutput(_mode, stdout): ParsedInvocationOutput {
            const parsed = parseClaudeStream(stdout);
            const terminal = requireClaudeTerminalEnvelope(parsed.events);
            return {
                output: terminal.finalText ?? parsed.finalText ?? '',
                sessionId: terminal.sessionId ?? parsed.sessionId,
                tokenUsage: terminal.tokenUsage,
                events: parsed.events,
            };
        },
        getDockerHomeMountTarget: () => ({providerName: provider, subdir: 'projects', containerPath: CONTAINER_CLAUDE_PROJECTS_DIR}),
    };
}

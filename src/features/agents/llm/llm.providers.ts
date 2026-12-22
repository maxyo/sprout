import type {Provider} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {getWorkerRuntimeConfig} from '../../../platform/config/config.helpers';
import {ProcessRunnerService} from '../../../platform/process-runner/process-runner.service';
import {CodexApiExecutorService} from './executors/api/codex.executor';
import {AnthropicApiExecutorService} from './executors/api/anthropic.executor';
import {DockerAgentExecutorService} from './executors/cli/docker-agent.executor';
import {CliSessionArtifactsService} from './sessions/cli-session-artifacts.service';
import {StorageService} from '../../storages';
import {AgentEgressRegistry} from './executors/runtime/egress/agent-egress.registry';
import {CliRunDirectoryMaintenanceService} from './executors/cli/cli-run-directory-maintenance.service';
export const llmExecutorProviders: Provider[] = [
    AnthropicApiExecutorService,
    CodexApiExecutorService,
    AgentEgressRegistry,
    CliRunDirectoryMaintenanceService,
    {
        provide: DockerAgentExecutorService,
        inject: [
            AppConfig,
            ProcessRunnerService,
            CliSessionArtifactsService,
            StorageService,
            AgentEgressRegistry,
        ],
        useFactory: (
            config: AppConfig,
            processRunner: ProcessRunnerService,
            sessions: CliSessionArtifactsService,
            storages: StorageService,
            egressRegistry: AgentEgressRegistry,
        ) => new DockerAgentExecutorService({
            timeoutMs: config.llmTimeoutMs,
            runtime: getWorkerRuntimeConfig(config),
            processRunner,
            sessions,
            storages,
            egressRegistry,
        }),
    },
];

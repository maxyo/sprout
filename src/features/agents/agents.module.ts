import {Module} from '@nestjs/common';
import {AuthModule} from '../identity/auth/auth.module';
import {MetricsModule} from '../../platform/metrics/metrics.module';
import {ProcessRunnerModule} from '../../platform/process-runner/process-runner.module';
import {UsersModule} from '../identity/users/users.module';
import {McpCoreModule} from '../mcp/mcp-core.module';
import {SubagentToolGroup} from '../mcp/tools/groups/subagent-tools.group';
import {LlmModule} from './llm/llm.module';
import {PromptsBuilderService} from './prompts/prompts-builder.service';
import {TeamPromptsService} from './prompts/team-prompts.service';
import {AgentService} from './runtime/agent.service';
import {AgentRunLifecycle} from './runtime/agent-run-lifecycle';
import {WorkerImagePullService} from './runtime/worker-image-pull.service';

@Module({
    imports: [LlmModule, AuthModule, UsersModule, MetricsModule, ProcessRunnerModule, McpCoreModule],
    providers: [
        TeamPromptsService,
        PromptsBuilderService,
        AgentRunLifecycle,
        AgentService,
        SubagentToolGroup,
        WorkerImagePullService,
    ],
    exports: [LlmModule, PromptsBuilderService, AgentService],
})
export class AgentsModule {}

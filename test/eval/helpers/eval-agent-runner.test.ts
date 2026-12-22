import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {DataSource} from 'typeorm';
import {PromptsBuilderService} from '../../../src/features/agents/prompts/prompts-builder.service';
import {ApprovalService} from '../../../src/features/approvals/approval.service';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {ApprovalGateway} from '../../../src/features/channels/core/contracts/chat.types';
import {UserIdentityEntity} from '../../../src/features/identity/users/entities/user-identity.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {McpApprovalService, type ApprovalDecision} from '../../../src/features/mcp/approvals/mcp-approval.service';
import {ResumeEventEntity} from '../../../src/features/workflows/entities/resume-event.entity';
import {WaitRequestEntity} from '../../../src/features/workflows/entities/wait-request.entity';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {ApprovalDeliveryOutboxEntity} from '../../../src/features/workflows/entities/workflow-recovery-state.entities';
import {createApprovalTestMetrics} from '../../features/approvals/approval-test-metrics';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const RUNNER_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-agent-runner.ts');

type RunInput = {
    userId?: string;
    teamId?: string | null;
    chat?: {teamId?: string; threadTs?: string; externalUserId?: string};
    prompt?: string;
    currentUserText?: string;
};

type EvalAgentRunnerInstance = {
    runEval(params: {
        userId: string;
        teamId?: string;
        agentName: string;
        prompt: string;
        observedAt?: string;
        provider: 'codex';
        credentialKind: 'openai_api_key';
        runtimeMode: 'agent';
        approvalScriptId?: string;
    }): Promise<unknown>;
};

type EvalAgentRunnerConstructor = new (...args: unknown[]) => EvalAgentRunnerInstance;
type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

let EvalAgentRunner: EvalAgentRunnerConstructor;
let EvalAuthorProvisioning: new (...args: unknown[]) => {
    applyRegisteredProfile(userId: string): Promise<void>;
    ensureAgentTelegramIdentity(userId: string): Promise<void>;
};
let approvalModule: {
    EvalApprovalScriptService: new () => {register(script: {default: 'approve' | 'deny'}): string};
    EvalApprovalGateway: new (...args: unknown[]) => ApprovalGateway;
    EvalChannelBootstrap: new (...args: unknown[]) => {onApplicationBootstrap(): void};
};
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(
                    path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)),
                    parent,
                    isMain,
                    options,
                );
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    const runnerModule = require(RUNNER_MODULE_PATH) as {
        EvalAgentRunner: EvalAgentRunnerConstructor;
    };
    EvalAgentRunner = runnerModule.EvalAgentRunner;
    EvalAuthorProvisioning = (require(path.join(OVERLAY_EVAL_ROOT, 'eval-conversation-author.service.ts')) as {
        EvalConversationAuthorProvisioningService: typeof EvalAuthorProvisioning;
    }).EvalConversationAuthorProvisioningService;
    approvalModule = require(path.join(OVERLAY_EVAL_ROOT, 'eval-approval.gateway.ts')) as typeof approvalModule;
});

after(() => {
    delete require.cache[RUNNER_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('EvalAgentRunner keeps credential routing separate from memory team authority', async () => {
    const seen: RunInput[] = [];
    let runNumber = 0;
    const runner = new EvalAgentRunner(
        {
            run: async (input: RunInput) => {
                seen.push(input);
                runNumber += 1;
                return {
                    status: 'completed',
                    result: '{}',
                    continuation: {kind: 'fresh', continuationId: `continuation-${runNumber}`},
                    runId: runNumber,
                    tokenUsage: null,
                };
            },
        },
        {byName: () => ({llm: {profile: 'balanced'}})},
        {preparePrincipal: async () => ({})},
        {
            prepareMemoryContext: async () => ({
                text: 'prepared memory preview',
                trace: {status: 'completed'},
            }),
            buildMemoryContext: async () => null,
        },
        {register: () => undefined},
        {
            applyRegisteredProfile: async () => undefined,
            ensureAgentTelegramIdentity: async () => undefined,
        },
    );

    const common = {
        userId: 'eval:user:one',
        agentName: 'eval-memory',
        prompt: 'remember this',
        provider: 'codex' as const,
        credentialKind: 'openai_api_key' as const,
        runtimeMode: 'agent' as const,
    };
    await runner.runEval({...common, teamId: 'eval:team:one'});
    await runner.runEval(common);

    assert.equal(seen[0]?.teamId, 'eval:team:one');
    assert.equal(seen[0]?.chat?.teamId, 'eval:team:one');
    assert.equal(seen[0]?.prompt, 'prepared memory preview\n\nremember this');
    assert.equal(seen[0]?.currentUserText, 'remember this');
    assert.equal(seen[1]?.teamId, null);
    assert.equal(seen[1]?.chat?.teamId, undefined);
    assert.equal(seen[1]?.currentUserText, 'remember this');
});

void test('EvalAgentRunner renders the supplied observation clock without changing its current message', async () => {
    const PromptBuilder = PromptsBuilderService as unknown as new (...args: unknown[]) => PromptsBuilderService;
    const prompts = new PromptBuilder(
        {}, {findLatestRunContext: async () => null}, null, null,
        {byName: () => ({memory: {read: false}})},
    );
    const conversationInputs: Array<Parameters<PromptsBuilderService['buildConversationPrompt']>[0]> = [];
    const renderConversation = prompts.buildConversationPrompt.bind(prompts);
    prompts.buildConversationPrompt = async (...args) => {
        conversationInputs.push(args[0]);
        return renderConversation(...args);
    };
    const dispatched: RunInput[] = [];
    const runner = new EvalAgentRunner(
        {
            run: async (input: RunInput) => {
                dispatched.push(input);
                return {
                    status: 'completed', result: '{}', runId: dispatched.length,
                    continuation: {kind: 'fresh', continuationId: `clock-${dispatched.length}`},
                    tokenUsage: null,
                };
            },
        },
        {byName: () => ({llm: {profile: 'balanced'}})},
        {preparePrincipal: async () => undefined},
        prompts,
        {register: () => undefined},
        {
            applyRegisteredProfile: async () => undefined,
            ensureAgentTelegramIdentity: async () => undefined,
        },
    );
    for (const observedAt of [new Date().toISOString(), '2020-06-15T09:00:00.000Z']) {
        const index = dispatched.length;
        await runner.runEval({
            userId: 'eval:clock', agentName: 'eval-memory',
            prompt: 'Record the reported incident.', observedAt,
            provider: 'codex', credentialKind: 'openai_api_key', runtimeMode: 'agent',
        });
        const input = conversationInputs[index];
        assert.equal(input.currentMessage?.createdAt, observedAt);
        assert.equal(input.currentMessages?.[0]?.createdAt, observedAt);
        assert.equal(input.currentMessage?.content, 'Record the reported incident.');
        assert.ok(dispatched[index].prompt?.includes(
            `- [user at=${observedAt}] Record the reported incident.`,
        ));
        assert.equal(dispatched[index].currentUserText, 'Record the reported incident.');
    }
});

void test('EvalAgentRunner binds scripted approve and deny to persisted Telegram principals', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [UserEntity, TeamEntity, UserIdentityEntity, WaitRequestEntity,
            ResumeEventEntity, WorkflowRunEntity, ApprovalDeliveryOutboxEntity],
    });
    await dataSource.initialize();
    try {
        const userRepository = dataSource.getRepository(UserEntity);
        const identityRepository = dataSource.getRepository(UserIdentityEntity);
        await dataSource.getRepository(TeamEntity).insert({teamId: 'eval:team', name: 'Eval'});
        const provisioning = new EvalAuthorProvisioning(
            {find: () => null}, null, null, userRepository, identityRepository,
        );
        const channels = new ChannelRegistryService(createApprovalTestMetrics());
        const scripts = new approvalModule.EvalApprovalScriptService();
        const gateway = new approvalModule.EvalApprovalGateway(scripts);
        new approvalModule.EvalChannelBootstrap(channels, gateway).onApplicationBootstrap();
        const approvals = new ApprovalService(dataSource, createApprovalTestMetrics());
        const mcpApprovals = new McpApprovalService(channels, undefined, approvals);
        const decisions: ApprovalDecision[] = [];
        const runner = new EvalAgentRunner(
            {
                run: async (input: RunInput) => {
                    const userId = input.userId;
                    assert.ok(userId);
                    const decision = await mcpApprovals.requestApproval({
                        toolName: 'eval_delete_widget',
                        args: {widgetId: userId},
                        level: 'critical',
                        context: {
                            agentName: 'eval-api', userId,
                            chat: {
                                channel: 'telegram', channelId: 'eval',
                                threadId: input.chat?.threadTs ?? null,
                                externalUserId: input.chat?.externalUserId ?? null,
                            },
                        },
                    });
                    decisions.push(decision);
                    return {
                        status: 'completed', result: JSON.stringify(decision),
                        continuation: {kind: 'fresh', continuationId: `continuation-${decisions.length}`},
                        runId: decisions.length, tokenUsage: null,
                    };
                },
            },
            {byName: () => ({llm: {profile: 'balanced'}})},
            {
                preparePrincipal: async (_reference: unknown, userId: string) => {
                    if (await userRepository.findOneBy({userId}) === null) {
                        await userRepository.insert({userId, teamId: 'eval:team'});
                    }
                },
            },
            {
                prepareMemoryContext: async () => ({text: null, trace: {status: 'completed'}}),
                buildMemoryContext: async () => null,
            },
            {register: () => undefined},
            provisioning,
        );
        const common = {
            agentName: 'eval-api', prompt: 'delete the widget', provider: 'codex' as const,
            credentialKind: 'openai_api_key' as const, runtimeMode: 'agent' as const,
        };
        for (const verdict of ['approve', 'deny'] as const) {
            await runner.runEval({
                ...common,
                userId: `eval:${verdict}`,
                approvalScriptId: scripts.register({default: verdict}),
            });
        }
        assert.equal(decisions[0]?.action, 'approved');
        assert.deepEqual(decisions[1], {action: 'denied', reason: 'approval_rejected'});
        const waits = await dataSource.getRepository(WaitRequestEntity).find();
        assert.deepEqual(waits.map((wait) => wait.status).sort(), ['rejected', 'resumed']);
        assert.equal(await identityRepository.countBy({channel: 'telegram'}), 2);

        const crossPrincipal = await mcpApprovals.requestApproval({
            toolName: 'eval_delete_widget', args: {widgetId: 'cross-principal'}, level: 'critical',
            context: {
                agentName: 'eval-api', userId: 'eval:approve',
                chat: {
                    channel: 'telegram', channelId: 'eval', externalUserId: 'eval:deny',
                    threadId: scripts.register({default: 'approve'}),
                },
            },
        });
        assert.equal(crossPrincipal.action, 'denied');

        await identityRepository.insert({
            channel: 'telegram', externalId: 'eval:conflicting', userId: 'eval:approve',
        });
        await assert.rejects(runner.runEval({
            ...common, userId: 'eval:conflicting',
            approvalScriptId: scripts.register({default: 'approve'}),
        }), /belongs to another user/u);
        assert.equal(decisions.length, 2);
        assert.equal((await identityRepository.findOneBy({
            channel: 'telegram', externalId: 'eval:conflicting',
        }))?.userId, 'eval:approve');
    } finally {
        await dataSource.destroy();
    }
});

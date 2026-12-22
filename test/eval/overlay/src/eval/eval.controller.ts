import type {IncomingMessage, ServerResponse} from 'node:http';
import {
    Body,
    Controller,
    Get,
    Headers,
    HttpException,
    HttpStatus,
    Logger,
    Param,
    Post,
    Req,
    Res,
} from '@nestjs/common';
import {EvalRunRequestSchema, EvalRunnerService, type EvalRunResponse} from './eval-runner.service';
import {EvalTraceRepository, type EvalTrace} from './eval-trace.repository';
import {
    bindEvalRequestLifetime,
    EVAL_REQUEST_TIMEOUT_HEADER,
    EvalRequestTimeoutMsSchema,
    type EvalRequestLifetime,
} from './eval-request-lifetime';
import {
    EvalWorkflowRunRequestSchema,
    EVAL_WORKFLOW_TEAM_ID,
    EvalWorkflowRunner,
    type EvalWorkflowRunResponse,
} from './eval-workflow-runner';
import {
    evalFixtureUserId,
    EvalFixtureStorageRequestSchema,
    EvalFixtureStorageService,
    type EvalFixtureStorageResponse,
} from './eval-fixture-storage.service';
import {UserService} from '../features/identity/users/user.service';
import {TeamService} from '../features/identity/users/team.service';
import {EvalGitLabDiscussionsRequestSchema} from './eval-gitlab-discussions.schemas';
import {
    EvalGitLabStubRequestSchema,
    EvalGitLabStubService,
    EvalGitLabStubStateRequestSchema,
} from './eval-gitlab-stub.service';
import {
    EvalAtlassianStubRequestSchema,
    EvalAtlassianStubService,
    EvalAtlassianStubUserRequestSchema,
    type EvalAtlassianStubResponse,
} from './eval-atlassian-stub.service';
import {z} from 'zod';
import {WorkflowStepStateService} from '../features/workflows/runtime/workflow-step-state.service';
import {
    WorkflowNameSchema,
    WorkflowStepIdSchema,
} from '../features/workflows/engine/common';
import {
    EvalDynamicWorkflowRunRequestSchema,
    EvalDynamicWorkflowRunner,
    type EvalDynamicWorkflowRunResponse,
} from './eval-dynamic-workflow-runner';
import {
    EvalLlmCredentialService,
    type EvalCredentialSeedResponse,
} from './eval-llm-credential.service';
import {EvalCredentialSeedRequestSchema} from './eval-request-contracts';

const EvalWorkflowStepOutputsRequestSchema = z.object({
    runId: z.uuid(),
    workflowName: WorkflowNameSchema,
    stepIds: z.array(WorkflowStepIdSchema).min(1).max(32).refine(
        (stepIds) => new Set(stepIds).size === stepIds.length,
        'stepIds must not contain duplicates',
    ),
}).strict();
import {
    EvalMemoryQueryRequestSchema,
    EvalMemoryService,
} from './eval-memory.service';
import {
    EvalConversationReplayRequestSchema,
    EvalConversationReplayService,
    type EvalConversationReplayResponse,
} from './eval-conversation-replay.service';
import {
    EvalFormationService,
    type EvalFormationExactJobResponse,
    type EvalFormationJobResponse,
} from './eval-formation.service';
import {
    EvalFormationDrainRequestSchema,
    EvalFormationDrainService,
    type EvalFormationDrainResponse,
} from './eval-formation-drain.service';
import {
    EvalConversationAuthorsProvisionRequestSchema,
    EvalConversationAuthorProvisioningService,
    type EvalConversationAuthorsProvisionResponse,
} from './eval-conversation-author.service';
import {EvalWorkflowStorageRetentionService} from './eval-workflow-storage-retention.service';
import {EvalWorkflowEvidenceService} from './eval-workflow-evidence.service';
import {EvalWorkflowDiagnosticsRequestSchema, type EvalWorkflowDiagnostics} from './eval-workflow-diagnostics.schemas';
import {EvalWorkflowEvidenceRequestSchema, type EvalWorkflowEvidenceResponse} from './eval-workflow-evidence.schemas';
import {EvalWorkflowMemoryFixtureService} from './eval-workflow-memory-fixture.service';
import {EvalTransportDiagnosticsService} from './eval-transport-diagnostics.service';
import {TransportCursorSchema, type TransportSnapshot} from './eval-transport-diagnostics';
import {EvalWorkflowMemoryFixtureRequestSchema, type EvalWorkflowMemoryFixtureResponse} from './eval-workflow-memory-fixture.schemas';

@Controller('eval')
export class EvalController {
    private readonly logger = new Logger(EvalController.name);

    constructor(
        private readonly runner: EvalRunnerService,
        private readonly workflows: EvalWorkflowRunner,
        private readonly traces: EvalTraceRepository,
        private readonly fixtures: EvalFixtureStorageService,
        private readonly workflowStorageRetention: EvalWorkflowStorageRetentionService,
        private readonly gitlabStub: EvalGitLabStubService,
        private readonly atlassianStub: EvalAtlassianStubService,
        private readonly memoryQueries: EvalMemoryService,
        private readonly users: UserService,
        private readonly workflowSteps: WorkflowStepStateService,
        private readonly dynamicWorkflows: EvalDynamicWorkflowRunner,
        private readonly llmCredentials: EvalLlmCredentialService,
        private readonly conversationReplay: EvalConversationReplayService,
        private readonly formation: EvalFormationService,
        private readonly formationDrain: EvalFormationDrainService,
        private readonly conversationAuthors: EvalConversationAuthorProvisioningService,
        private readonly workflowEvidence: EvalWorkflowEvidenceService,
        private readonly teams: TeamService,
        private readonly workflowMemoryFixtures: EvalWorkflowMemoryFixtureService,
        private readonly transportDiagnostics: EvalTransportDiagnosticsService,
    ) {}

    @Get('formation/job/:jobId')
    async getFormationJob(
        @Param('jobId') rawJobId: string,
    ): Promise<EvalFormationExactJobResponse> {
        const jobId = z.uuid().safeParse(rawJobId);
        if (!jobId.success) {
            throw new HttpException({message: 'invalid formation job id'}, HttpStatus.BAD_REQUEST);
        }
        return this.formation.byJobId(jobId.data);
    }

    @Post('conversation/authors')
    async provisionConversationAuthors(
        @Body() body: unknown,
    ): Promise<EvalConversationAuthorsProvisionResponse> {
        const parsed = EvalConversationAuthorsProvisionRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid conversation author provision request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            return await this.conversationAuthors.provision(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval conversation author provision failed: ${message}`);
            throw new HttpException({message}, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Get('formation/:sourceRunId')
    async getFormation(@Param('sourceRunId') rawSourceRunId: string): Promise<EvalFormationJobResponse> {
        const sourceRunId = z.coerce.number().int().positive().safeParse(rawSourceRunId);
        if (!sourceRunId.success) {
            throw new HttpException({message: 'invalid source run id'}, HttpStatus.BAD_REQUEST);
        }
        return this.formation.bySourceRunId(sourceRunId.data);
    }

    @Post('formation/drain')
    async drainFormation(@Body() body: unknown): Promise<EvalFormationDrainResponse> {
        const parsed = EvalFormationDrainRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid eval formation drain request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            return await this.formationDrain.drain(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval formation drain failed: ${message}`);
            throw new HttpException({message}, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('credentials')
    async seedCredentials(@Body() body: unknown): Promise<EvalCredentialSeedResponse> {
        const parsed = EvalCredentialSeedRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid eval credential seed request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            return await this.llmCredentials.seed(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval credential seed failed: ${message}`);
            throw new HttpException({message}, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('dynamic-workflow')
    async dynamicWorkflow(
        @Body() body: unknown,
        @Headers(EVAL_REQUEST_TIMEOUT_HEADER) timeoutHeader: string | undefined,
        @Req() request: IncomingMessage,
        @Res({passthrough: true}) response: ServerResponse,
    ): Promise<EvalDynamicWorkflowRunResponse> {
        const parsed = EvalDynamicWorkflowRunRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid dynamic workflow eval request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        const lifetime = requestLifetime(request, response, timeoutHeader);
        try {
            return await this.dynamicWorkflows.run(parsed.data, lifetime.signal);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval dynamic workflow failed: ${message}`);
            throw new HttpException(
                {message},
                lifetime.signal.aborted
                    ? HttpStatus.REQUEST_TIMEOUT
                    : HttpStatus.INTERNAL_SERVER_ERROR,
            );
        } finally {
            lifetime.dispose();
        }
    }

    @Post('workflow-evidence')
    async collectWorkflowEvidence(@Body() body: unknown): Promise<EvalWorkflowEvidenceResponse> {
        const parsed = EvalWorkflowEvidenceRequestSchema.safeParse(body);
        if (!parsed.success) throw new HttpException('invalid workflow evidence request', HttpStatus.BAD_REQUEST);
        return this.workflowEvidence.collect(parsed.data);
    }

    @Post('workflow-diagnostics')
    async collectWorkflowDiagnostics(@Body() body: unknown): Promise<EvalWorkflowDiagnostics> {
        const parsed = EvalWorkflowDiagnosticsRequestSchema.safeParse(body);
        if (!parsed.success) throw new HttpException('invalid workflow diagnostics request', HttpStatus.BAD_REQUEST);
        return this.workflowEvidence.getDiagnostics(parsed.data);
    }

    @Post('workflow-steps')
    async workflowStepOutputs(@Body() body: unknown): Promise<{
        steps: Array<{stepId: string; status: string; output: unknown}>;
    }> {
        const parsed = EvalWorkflowStepOutputsRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid workflow steps request', HttpStatus.BAD_REQUEST);
        }
        const steps = (await Promise.all(parsed.data.stepIds.map((stepId) =>
            this.workflowSteps.getLatestForStep(
                parsed.data.runId,
                parsed.data.workflowName,
                stepId,
                {includeOutput: true},
            )
        ))).filter((step) => step !== null);
        return {
            steps: steps.map(({stepId, status, output}) => ({
                stepId,
                status,
                output: output ?? null,
            })),
        };
    }

    @Post('fixture-storage')
    async provisionFixtureStorage(
        @Body() body: unknown,
    ): Promise<EvalFixtureStorageResponse> {
        const parsed = EvalFixtureStorageRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                'invalid eval fixture storage request',
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            const userId = evalFixtureUserId(parsed.data.workflowRunId);
            if (parsed.data.teamId !== undefined) await this.teams.ensureSystemTeam(parsed.data.teamId);
            await this.users.getOrCreateCanonical(userId, undefined, parsed.data.teamId ?? EVAL_WORKFLOW_TEAM_ID);
            return await this.fixtures.provision(parsed.data, {userId});
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval fixture storage failed: ${message}`);
            throw new HttpException(message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('gitlab-stub')
    async provisionGitLabStub(@Body() body: unknown): Promise<unknown> {
        const parsed = EvalGitLabStubRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                'invalid eval gitlab stub request',
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            if (parsed.data.teamId !== undefined) await this.teams.ensureSystemTeam(parsed.data.teamId);
            await this.users.getOrCreateCanonical(
                parsed.data.userId,
                undefined,
                parsed.data.teamId ?? EVAL_WORKFLOW_TEAM_ID,
            );
            return await this.gitlabStub.provision(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval gitlab stub failed: ${message}`);
            throw new HttpException(message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('gitlab-stub/state')
    async gitLabStubState(@Body() body: unknown): Promise<unknown> {
        const parsed = EvalGitLabStubStateRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid request', HttpStatus.BAD_REQUEST);
        }
        return {
            state: await this.gitlabStub.stubState(
                parsed.data.userId,
                parsed.data.repositorySnapshot,
            ),
        };
    }

    @Post('gitlab-stub/discussions')
    async appendGitLabDiscussions(@Body() body: unknown): Promise<unknown> {
        const parsed = EvalGitLabDiscussionsRequestSchema.safeParse(body);
        if (!parsed.success) throw new HttpException('invalid discussion fixture request', HttpStatus.BAD_REQUEST);
        return this.gitlabStub.appendDiscussions(parsed.data);
    }

    @Post('atlassian-stub')
    async provisionAtlassianStub(@Body() body: unknown): Promise<EvalAtlassianStubResponse> {
        const parsed = EvalAtlassianStubRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid eval atlassian stub request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        try {
            if (parsed.data.teamId !== undefined) await this.teams.ensureSystemTeam(parsed.data.teamId);
            await this.users.getOrCreateCanonical(
                parsed.data.userId,
                undefined,
                parsed.data.teamId ?? EVAL_WORKFLOW_TEAM_ID,
            );
            return await this.atlassianStub.provision(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval atlassian stub failed: ${message}`);
            throw new HttpException(message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('atlassian-stub/state')
    atlassianStubState(@Body() body: unknown): {state: unknown} {
        const parsed = EvalAtlassianStubUserRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid request', HttpStatus.BAD_REQUEST);
        }
        return {state: this.atlassianStub.state(parsed.data.userId)};
    }

    @Post('atlassian-stub/release')
    async releaseAtlassianStub(@Body() body: unknown): Promise<{released: true}> {
        const parsed = EvalAtlassianStubUserRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid request', HttpStatus.BAD_REQUEST);
        }
        await this.atlassianStub.release(parsed.data.userId);
        return {released: true};
    }

    @Post('workflow-memory-fixture')
    async provisionWorkflowMemoryFixture(@Body() body: unknown): Promise<EvalWorkflowMemoryFixtureResponse> {
        const parsed = EvalWorkflowMemoryFixtureRequestSchema.safeParse(body);
        if (!parsed.success) throw new HttpException('invalid workflow memory fixture request', HttpStatus.BAD_REQUEST);
        try {
            return await this.workflowMemoryFixtures.provision(parsed.data);
        } catch {
            this.logger.warn('eval workflow memory fixture failed');
            throw new HttpException('eval workflow memory fixture failed', HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('memory/query')
    async memoryQuery(@Body() body: unknown): Promise<unknown> {
        const parsed = EvalMemoryQueryRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid request', HttpStatus.BAD_REQUEST);
        }
        try {
            return await this.memoryQueries.query(parsed.data);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval memory query failed: ${message}`);
            throw new HttpException(message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    @Post('gitlab-stub/release')
    async releaseGitLabStub(@Body() body: unknown): Promise<{released: true}> {
        const parsed = z.object({userId: z.string().min(1)}).safeParse(body);
        if (!parsed.success) {
            throw new HttpException('invalid request', HttpStatus.BAD_REQUEST);
        }
        await this.gitlabStub.release(parsed.data.userId);
        return {released: true};
    }

    @Post('fixture-storage/release')
    async releaseFixtureStorage(@Body() body: unknown): Promise<{released: true}> {
        const parsed = EvalFixtureStorageRequestSchema
            .pick({storageName: true, workflowRunId: true})
            .safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                'invalid eval fixture storage release request',
                HttpStatus.BAD_REQUEST,
            );
        }
        await this.fixtures.release(
            parsed.data.storageName,
            parsed.data.workflowRunId,
            {userId: evalFixtureUserId(parsed.data.workflowRunId)},
        );
        return {released: true};
    }

    @Post('workflow-storage/release')
    async releaseWorkflowStorage(@Body() body: unknown): Promise<{released: true}> {
        const parsed = z.object({
            userId: z.string().trim().regex(/^eval:/u),
            workflowRunId: z.uuid(),
        }).strict().safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                'invalid eval workflow storage release request',
                HttpStatus.BAD_REQUEST,
            );
        }
        await this.workflowStorageRetention.release(parsed.data.userId, parsed.data.workflowRunId);
        return {released: true};
    }

    @Post('run')
    async run(
        @Body() body: unknown,
        @Headers(EVAL_REQUEST_TIMEOUT_HEADER) timeoutHeader: string | undefined,
        @Req() request: IncomingMessage,
        @Res({passthrough: true}) response: ServerResponse,
    ): Promise<EvalRunResponse> {
        const parsed = EvalRunRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        const lifetime = requestLifetime(request, response, timeoutHeader);
        try {
            return await this.runner.run(parsed.data, lifetime.signal);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval run failed: ${message}`);
            throw new HttpException(
                {success: false, result: message},
                lifetime.signal.aborted ? HttpStatus.REQUEST_TIMEOUT : HttpStatus.INTERNAL_SERVER_ERROR,
            );
        } finally {
            lifetime.dispose();
        }
    }

    @Post('conversation/replay')
    async replayConversation(
        @Body() body: unknown,
        @Headers(EVAL_REQUEST_TIMEOUT_HEADER) timeoutHeader: string | undefined,
        @Req() request: IncomingMessage,
        @Res({passthrough: true}) response: ServerResponse,
    ): Promise<EvalConversationReplayResponse> {
        const parsed = EvalConversationReplayRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid conversation replay request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        const lifetime = requestLifetime(request, response, timeoutHeader);
        try {
            return await this.conversationReplay.replay(parsed.data, lifetime.signal);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval conversation replay failed: ${message}`);
            throw new HttpException(
                {message},
                lifetime.signal.aborted
                    ? HttpStatus.REQUEST_TIMEOUT
                    : HttpStatus.INTERNAL_SERVER_ERROR,
            );
        } finally {
            lifetime.dispose();
        }
    }

    @Post('workflow')
    async workflow(
        @Body() body: unknown,
        @Headers(EVAL_REQUEST_TIMEOUT_HEADER) timeoutHeader: string | undefined,
        @Req() request: IncomingMessage,
        @Res({passthrough: true}) response: ServerResponse,
    ): Promise<EvalWorkflowRunResponse> {
        const parsed = EvalWorkflowRunRequestSchema.safeParse(body);
        if (!parsed.success) {
            throw new HttpException(
                {message: 'invalid request', issues: parsed.error.issues},
                HttpStatus.BAD_REQUEST,
            );
        }
        const lifetime = requestLifetime(request, response, timeoutHeader);
        try {
            return await this.workflows.run(parsed.data, lifetime.signal);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.warn(`eval workflow failed: ${message}`);
            throw new HttpException(
                {message},
                lifetime.signal.aborted
                    ? HttpStatus.REQUEST_TIMEOUT
                    : HttpStatus.INTERNAL_SERVER_ERROR,
            );
        } finally {
            lifetime.dispose();
        }
    }

    @Get('trace/:runId')
    async trace(@Param('runId') runIdRaw: string): Promise<EvalTrace> {
        const runId = Number.parseInt(runIdRaw, 10);
        if (!Number.isInteger(runId) || runId <= 0) {
            throw new HttpException({message: 'invalid runId'}, HttpStatus.BAD_REQUEST);
        }
        const trace = await this.traces.getTrace(runId);
        if (!trace) {
            throw new HttpException({message: `run ${runId} not found`}, HttpStatus.NOT_FOUND);
        }
        return trace;
    }

    @Get('transport-diagnostics/cursor')
    transportCursor(): Promise<{eventId: number}> {
        return this.transportDiagnostics.cursor();
    }

    @Get('transport-diagnostics/after/:eventId')
    transportSnapshot(@Param('eventId') rawEventId: string): Promise<TransportSnapshot> {
        const cursor = TransportCursorSchema.safeParse({eventId: Number(rawEventId)});
        if (!/^\d+$/u.test(rawEventId) || !cursor.success) {
            throw new HttpException({message: 'invalid transport event cursor'}, HttpStatus.BAD_REQUEST);
        }
        return this.transportDiagnostics.snapshot(cursor.data.eventId);
    }
}

function requestLifetime(
    request: IncomingMessage,
    response: ServerResponse,
    timeoutHeader: string | undefined,
): EvalRequestLifetime {
    const timeout = EvalRequestTimeoutMsSchema.safeParse(timeoutHeader);
    if (!timeout.success) {
        throw new HttpException(
            {message: `invalid ${EVAL_REQUEST_TIMEOUT_HEADER}`, issues: timeout.error.issues},
            HttpStatus.BAD_REQUEST,
        );
    }
    return bindEvalRequestLifetime(request, response, timeout.data);
}

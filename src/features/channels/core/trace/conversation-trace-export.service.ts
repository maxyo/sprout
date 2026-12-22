import {createWriteStream} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Injectable} from '@nestjs/common';
import archiver from 'archiver';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    LlmRawTraceEventService,
    LlmRawTraceJsonValueSchema,
    type LlmRawTraceEvent,
} from '../../../agents/llm/raw-trace';
import {
    LlmContinuationStore,
    type LlmContinuationForensicRecord,
} from '../../../agents/llm/sessions/llm-continuation.store';
import {ChannelRegistryService} from '../channel-registry.service';
import type {ChatContext} from '../contracts/chat.types';
import {resolveConversationTraceId} from '../conversation/channel-scope.util';
import {UserService} from '../../../identity/users/user.service';
import {
    DynamicWorkflowSourceSchema,
    type DynamicWorkflowSource,
} from '../../../workflows/dynamic/dynamic-workflow.contracts';
import {stableSha256} from '../../../workflows/engine/common';

const IdentifierSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);
const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const TraceTableSchema = z.looseObject({name: IdentifierSchema});
const TraceColumnSchema = z.looseObject({name: IdentifierSchema});
const TraceRunReferenceSchema = z.looseObject({
    id: z.number().int().positive(),
    sessionId: z.string().min(1).nullable().optional(),
});
const SqliteBooleanSchema = z.union([z.boolean(), z.literal(0), z.literal(1)])
    .transform((value) => value === true || value === 1);
const TraceContinuationIdSchema = z.looseObject({id: z.string().min(1)});
const TraceCheckpointSchema = z.looseObject({
    id: z.string().min(1),
    workflowRunId: z.string().min(1),
    ownerUserId: z.string().min(1),
    parentCheckpointId: z.string().min(1).nullable().optional(),
    continuationId: z.string().min(1),
});
const TraceStepMetadataSchema = z.looseObject({
    sessionRef: z.string().min(1).nullable().optional(),
});
const WorkflowTraceRowSchema = z.looseObject({
    id: z.string().min(1),
    workflowName: z.string().min(1),
    workflowDisplayName: z.string().nullable().optional(),
    workflowDescription: z.string().nullable().optional(),
    workflowSource: z.enum(['catalog', 'dynamic']).optional(),
    dynamicWorkflowDefinitionId: z.string().nullable().optional(),
    dynamicWorkflowDefinitionDigest: Sha256DigestSchema.nullable().optional(),
    executableSnapshotJson: z.string().optional(),
    launchChannel: z.string().min(1).nullable().optional(),
    launchChannelId: z.string().min(1).nullable().optional(),
    launchThreadId: z.string().min(1).nullable().optional(),
    launchExternalUserId: z.string().min(1).nullable().optional(),
    launchTenantId: z.string().min(1).nullable().optional(),
    launchIsDirectMessage: SqliteBooleanSchema.optional(),
    conversationTraceId: z.string().min(1).nullable().optional(),
});

const LegacyDynamicWorkflowRowSchema = z.looseObject({
    id: z.string().min(1),
    sourceDigest: Sha256DigestSchema,
    sourceJson: z.string().min(1),
});

const DynamicWorkflowSourceManifestSchema = z.discriminatedUnion('availability', [
    z.object({
        availability: z.enum(['not_dynamic', 'unavailable_legacy']),
        path: z.null(),
        sourceDigest: z.null(),
    }).strict(),
    z.object({
        availability: z.enum(['available_snapshot', 'available_legacy']),
        path: z.string().min(1),
        sourceDigest: Sha256DigestSchema,
    }).strict(),
]);

type DynamicWorkflowSourceManifest = z.infer<
    typeof DynamicWorkflowSourceManifestSchema
>;

type DynamicWorkflowSourceExport = Readonly<{
    manifest: DynamicWorkflowSourceManifest;
    source: DynamicWorkflowSource | null;
}>;

type WorkflowTraceTables = Record<string, Array<Record<string, unknown>>>;

type ProviderSessionArtifact = Readonly<{
    path: string;
    content: Buffer;
}>;

type ProviderSessionExport = Readonly<{
    continuations: unknown[];
    artifacts: ProviderSessionArtifact[];
}>;

type ParsedJsonDocument = Readonly<{ok: true; value: unknown}> | Readonly<{ok: false}>;

export type ConversationTraceExportResult = Readonly<{
    filename: string;
    workflowCount: number;
    sessionRunCount: number;
}>;

@Injectable()
export class ConversationTraceExportService {
    constructor(
        private readonly dataSource: DataSource,
        private readonly channels: ChannelRegistryService,
        private readonly users: UserService,
        private readonly rawTraceEvents: LlmRawTraceEventService,
        private readonly continuations: LlmContinuationStore,
    ) {}

    async exportToPrivate(ctx: ChatContext): Promise<ConversationTraceExportResult> {
        const user = await this.users.getOrCreateForChannel(ctx.channel, ctx.externalUserId);
        if (user.userId !== ctx.userId || !this.users.isAdmin(user)) {
            throw new Error('Conversation forensic trace export requires an exact admin identity.');
        }
        const adapter = this.channels.get(ctx.channel);
        if (adapter.client.postPrivateFile === undefined) {
            throw new Error(`Channel "${ctx.channel}" does not support private file delivery.`);
        }
        const traceId = resolveConversationTraceId(ctx);
        const snapshotAt = new Date().toISOString();
        const temporaryDirectory = await mkdtemp(join(tmpdir(), 'sprout-trace-'));
        const filename = `sprout-trace-${safeFilenamePart(traceId)}-${Date.now()}.zip`;
        const archivePath = join(temporaryDirectory, filename);
        try {
            const result = await this.writeArchive({ctx, traceId, snapshotAt, archivePath, filename});
            await adapter.client.postPrivateFile(ctx, {
                path: archivePath,
                filename,
                contentType: 'application/zip',
                title: `Sprout trace: ${traceId}`,
            });
            return result;
        } finally {
            await rm(temporaryDirectory, {recursive: true, force: true});
        }
    }

    async exportWorkflowToPrivate(
        ctx: ChatContext,
        workflowRunId: string,
    ): Promise<ConversationTraceExportResult> {
        const user = await this.users.getOrCreateForChannel(ctx.channel, ctx.externalUserId);
        if (user.userId !== ctx.userId || !this.users.isAdmin(user)) {
            throw new Error('Conversation forensic trace export requires an exact admin identity.');
        }
        const normalizedWorkflowRunId = z.string().trim().min(1).parse(workflowRunId);
        const adapter = this.channels.get(ctx.channel);
        if (adapter.client.postPrivateFile === undefined) {
            throw new Error(`Channel "${ctx.channel}" does not support private file delivery.`);
        }
        const traceId = resolveConversationTraceId(ctx);
        const snapshotAt = new Date().toISOString();
        const temporaryDirectory = await mkdtemp(join(tmpdir(), 'sprout-trace-'));
        const filename = `sprout-workflow-trace-${safeFilenamePart(normalizedWorkflowRunId)}-${Date.now()}.zip`;
        const archivePath = join(temporaryDirectory, filename);
        try {
            const result = await this.writeArchive({
                ctx,
                traceId,
                snapshotAt,
                archivePath,
                filename,
                rootWorkflowRunId: normalizedWorkflowRunId,
            });
            await adapter.client.postPrivateFile(ctx, {
                path: archivePath,
                filename,
                contentType: 'application/zip',
                title: `Sprout workflow trace: ${normalizedWorkflowRunId}`,
            });
            return result;
        } finally {
            await rm(temporaryDirectory, {recursive: true, force: true});
        }
    }

    private async writeArchive(input: {
        ctx: ChatContext;
        traceId: string;
        snapshotAt: string;
        archivePath: string;
        filename: string;
        rootWorkflowRunId?: string;
    }): Promise<ConversationTraceExportResult> {
        const rawSessionRuns = input.rootWorkflowRunId === undefined
            ? await this.loadSessionRuns(input.traceId)
            : [];
        const rawWorkflows = input.rootWorkflowRunId === undefined
            ? await this.dataSource.query<Array<Record<string, unknown>>>(
                'SELECT * FROM "workflow_runs" WHERE "conversationTraceId" = ? ORDER BY "createdAt", "id"',
                [input.traceId],
            )
            : await this.loadWorkflowRunTree(input.rootWorkflowRunId);
        if (input.rootWorkflowRunId !== undefined && rawWorkflows.length === 0) {
            throw new Error(`Workflow run "${input.rootWorkflowRunId}" does not exist.`);
        }
        const workflows = rawWorkflows.map((row) => WorkflowTraceRowSchema.parse(row));
        const rootWorkflow = input.rootWorkflowRunId === undefined
            ? null
            : workflows.find((workflow) => workflow.id === input.rootWorkflowRunId) ?? null;
        if (input.rootWorkflowRunId !== undefined && rootWorkflow === null) {
            throw new Error(`Workflow run "${input.rootWorkflowRunId}" does not exist.`);
        }
        const workflowIds = workflows.map((row) => row.id);
        const rawSessionToolCalls = input.rootWorkflowRunId === undefined
            ? await this.dataSource.query<Array<Record<string, unknown>>>(
            `WITH RECURSIVE "session_run_ids"("id") AS (
                SELECT "id" FROM "runs" WHERE "scopeId" = ? AND "workflowRunId" IS NULL
                UNION
                SELECT "child"."id" FROM "runs" AS "child"
                JOIN "session_run_ids" AS "parent" ON "child"."parentRunId" = "parent"."id"
                WHERE "child"."workflowRunId" IS NULL
            )
            SELECT "tool".* FROM "tool_call_logs" AS "tool"
            JOIN "session_run_ids" ON "session_run_ids"."id" = "tool"."runId"
            WHERE "tool"."workflowRunId" IS NULL ORDER BY "tool"."id"`,
            [input.traceId],
        )
            : [];
        const scopedContinuationRows = input.rootWorkflowRunId === undefined
            ? await this.dataSource.query<unknown[]>(
                'SELECT "id" FROM "llm_continuations" WHERE "scopeId" = ? AND "usage" = ? ORDER BY "createdAt", "id"',
                [input.traceId, 'interactive'],
            )
            : [];
        const workflowTables = await this.workflowTraceTables();
        const rawWorkflowRelations = input.rootWorkflowRunId === undefined
            ? await this.dataSource.query<Array<Record<string, unknown>>>(
                `SELECT * FROM "workflow_run_relations"
                 WHERE EXISTS (
                    SELECT 1 FROM "workflow_runs" AS "traced"
                    WHERE "traced"."conversationTraceId" = ?
                      AND ("traced"."id" = "parentWorkflowRunId"
                        OR "traced"."id" = "childWorkflowRunId")
                 )
                 ORDER BY "id"`,
                [input.traceId],
            )
            : await this.loadWorkflowRelations(workflowIds);
        const rawWorkflowTraces = new Map<string, WorkflowTraceTables>();
        const workflowToolCallCounts = new Map<string, number>();
        for (const workflowId of workflowIds) {
            const tables: WorkflowTraceTables = {};
            for (const table of workflowTables) {
                const rows = await this.dataSource.query<Array<Record<string, unknown>>>(
                    `SELECT * FROM "${table}" WHERE "workflowRunId" = ?`,
                    [workflowId],
                );
                tables[table] = rows;
                if (table === 'tool_call_logs') {
                    workflowToolCallCounts.set(workflowId, rows.length);
                }
            }
            rawWorkflowTraces.set(workflowId, tables);
        }
        const dynamicSources = new Map<string, DynamicWorkflowSourceExport>();
        await Promise.all(workflows.map(async (workflow) => {
            dynamicSources.set(
                workflow.id,
                await this.resolveDynamicWorkflowSource(workflow),
            );
        }));

        const sessionRuns = rawSessionRuns.map((row) => this.plaintextRecord(row));
        const sessionToolCalls = rawSessionToolCalls.map((row) => this.plaintextRecord(row));
        const workflowRelations = rawWorkflowRelations.map((row) => this.plaintextRecord(row));
        const plaintextWorkflows = new Map<string, Record<string, unknown>>();
        for (const workflow of workflows) {
            plaintextWorkflows.set(workflow.id, this.plaintextRecord(workflow));
        }
        const workflowTraces = new Map<string, WorkflowTraceTables>();
        for (const [workflowId, tables] of rawWorkflowTraces) {
            const plaintextTables: WorkflowTraceTables = {};
            for (const [table, rows] of Object.entries(tables)) {
                plaintextTables[table] = rows.map((row) => this.plaintextRecord(row));
            }
            workflowTraces.set(workflowId, plaintextTables);
        }
        const checkpointChain = await this.loadWorkflowCheckpointChain(workflowTraces);
        const runReferences = collectRunReferences(sessionRuns, workflowTraces);
        const continuationIds = new Set(runReferences.continuationIds);
        for (const rawRow of scopedContinuationRows) {
            continuationIds.add(TraceContinuationIdSchema.parse(rawRow).id);
        }
        for (const checkpoint of checkpointChain.rows) {
            continuationIds.add(TraceCheckpointSchema.parse(checkpoint).continuationId);
        }
        const continuationChain = continuationIds.size === 0
            ? {records: [], missingIds: []}
            : await this.continuations.readForensicChain([...continuationIds]);
        const providerSessions = exportProviderSessions(continuationChain.records);
        const revocations = await this.loadContinuationRevocations(
            continuationChain.records.map((record) => record.id),
        );
        const persistedRawEvents = runReferences.runIds.length === 0 && workflowIds.length === 0
            ? []
            : await this.rawTraceEvents.list({
                ...(runReferences.runIds.length > 0 ? {runIds: runReferences.runIds} : {}),
                ...(workflowIds.length > 0 ? {workflowRunIds: workflowIds} : {}),
            });
        const rawEvents = persistedRawEvents.map((event): LlmRawTraceEvent => ({
            ...event,
            payload: LlmRawTraceJsonValueSchema.parse(
                plaintextExportValue(event.payload),
            ),
        }));
        const rawTraceProfile = describeRawTrace(
            rawEvents,
            providerSessions.artifacts.length,
            sessionToolCalls.length + [...workflowToolCallCounts.values()].reduce(
                (total, count) => total + count,
                0,
            ),
            runReferences.runIds,
        );

        const manifest = {
            format: 'sprout.conversation-trace',
            version: 1,
            traceMode: 'admin-plaintext-forensic',
            traceProfile: {
                access: 'admin-only',
                confidentiality: 'plaintext',
                purpose: 'forensic',
            },
            selection: input.rootWorkflowRunId === undefined
                ? {kind: 'conversation'}
                : {
                    kind: 'workflow',
                    rootWorkflowRunId: input.rootWorkflowRunId,
                    includesRecursiveChildren: true,
                },
            snapshotAt: input.snapshotAt,
            conversation: {
                traceId: rootWorkflow?.conversationTraceId ?? (
                    input.rootWorkflowRunId === undefined ? input.traceId : null
                ),
                channel: rootWorkflow?.launchChannel ?? (
                    input.rootWorkflowRunId === undefined ? input.ctx.channel : null
                ),
                channelId: rootWorkflow?.launchChannelId ?? (
                    input.rootWorkflowRunId === undefined ? input.ctx.channelId : null
                ),
                threadId: rootWorkflow?.launchThreadId ?? (
                    input.rootWorkflowRunId === undefined ? input.ctx.threadId : null
                ),
                tenantId: rootWorkflow?.launchTenantId ?? (
                    input.rootWorkflowRunId === undefined ? input.ctx.tenantId : null
                ),
                isDirectMessage: rootWorkflow?.launchIsDirectMessage ?? (
                    input.rootWorkflowRunId === undefined ? input.ctx.isDirectMessage : null
                ),
                launchExternalUserId: rootWorkflow?.launchExternalUserId ?? null,
                requestedByUserId: input.ctx.userId,
                requestedByExternalUserId: input.ctx.externalUserId,
            },
            session: {
                runCount: sessionRuns.length,
                continuationCount: providerSessions.continuations.length,
                missingContinuationCount: continuationChain.missingIds.length,
                checkpointCount: checkpointChain.rows.length,
                toolCallCount: sessionToolCalls.length,
            },
            rawTrace: {
                path: 'raw-trace/events.json',
                eventCount: rawEvents.length,
                providerEventCount: rawTraceProfile.providerEventCount,
                providerExchangeCount: rawTraceProfile.providerExchangeCount,
                unmatchedProviderExchangeCount:
                    rawTraceProfile.unmatchedProviderExchangeCount,
                toolEventCount: rawTraceProfile.toolEventCount,
                toolExchangeCount: rawTraceProfile.toolExchangeCount,
                unmatchedToolExchangeCount: rawTraceProfile.unmatchedToolExchangeCount,
                unavailableToolPayloadCount: rawTraceProfile.unavailableToolPayloadCount,
                persistedToolCallCount: rawTraceProfile.persistedToolCallCount,
                expectedRunCount: rawTraceProfile.expectedRunCount,
                coveredRunCount: rawTraceProfile.coveredRunCount,
                missingRunCount: rawTraceProfile.missingRunCount,
                completeness: rawTraceProfile.completeness,
                cliArtifactCount: providerSessions.artifacts.length,
            },
            workflows: workflows.map((workflow) => ({
                id: workflow.id,
                workflowName: workflow.workflowName,
                workflowDisplayName: workflow.workflowDisplayName ?? workflow.workflowName,
                workflowDescription: workflow.workflowDescription === null
                    || workflow.workflowDescription === undefined
                    ? null
                    : workflow.workflowDescription,
                status: workflow.status,
                createdAt: workflow.createdAt,
                finishedAt: workflow.finishedAt,
                toolCallCount: workflowToolCallCounts.get(workflow.id) ?? 0,
                dynamicWorkflowSource: requireDynamicSource(
                    dynamicSources,
                    workflow.id,
                ).manifest,
                incomplete: !['completed', 'failed', 'cancelled', 'recovery_required'].includes(String(workflow.status)),
            })),
            limitations: [
                'Only persisted data is included; model reasoning that was not persisted cannot be reconstructed.',
                'Raw events and historical rows older than the configured history TTL may no longer exist.',
                'Values redacted before persistence cannot be reconstructed.',
                'Authored dynamic workflow source has a dedicated validated file when available.',
                'CLI provider-session artifacts are native executor JSONL, not wire-exact provider HTTP traces.',
                'Workflow runs created before exact conversation lineage are not inferred.',
            ],
        };

        assertPlaintextArchiveValue({
            manifest,
            sessionRuns,
            sessionToolCalls,
            continuations: providerSessions.continuations,
            continuationMissingIds: continuationChain.missingIds,
            checkpoints: checkpointChain.rows,
            checkpointMissingIds: checkpointChain.missingIds,
            revocations,
            rawEvents,
            workflows: [...plaintextWorkflows.values()],
            workflowRelations,
            workflowTraces: [...workflowTraces.values()],
            dynamicSources: [...dynamicSources.values()].map((source) => source.source),
        });
        const output = createWriteStream(input.archivePath, {mode: 0o600});
        const zip = archiver('zip', {zlib: {level: 9}});
        const completed = new Promise<void>((resolve, reject) => {
            output.once('close', resolve);
            output.once('error', reject);
            zip.once('error', reject);
        });
        zip.pipe(output);
        appendJson(zip, 'manifest.json', manifest);
        appendJson(zip, 'session/agent-runs.json', sessionRuns);
        appendJson(zip, 'session/tool-calls.json', sessionToolCalls);
        appendJson(zip, 'session/continuations.json', providerSessions.continuations);
        appendJson(zip, 'session/missing-continuation-ids.json', continuationChain.missingIds);
        appendJson(zip, 'session/workflow-checkpoints.json', checkpointChain.rows);
        appendJson(zip, 'session/missing-workflow-checkpoint-ids.json', checkpointChain.missingIds);
        appendJson(zip, 'session/continuation-revocations.json', revocations);
        appendJson(zip, 'raw-trace/events.json', rawEvents);
        for (const artifact of providerSessions.artifacts) {
            zip.append(artifact.content, {name: artifact.path});
        }
        for (const workflow of workflows) {
            const workflowId = workflow.id;
            appendJson(zip, `workflows/${workflowId}/trace.json`, {
                workflowRun: requireMapValue(plaintextWorkflows, workflowId),
                relations: workflowRelations.filter((relation) =>
                    relation.parentWorkflowRunId === workflowId
                    || relation.childWorkflowRunId === workflowId),
                tables: workflowTraces.get(workflowId) ?? {},
            });
            const dynamicSource = requireDynamicSource(dynamicSources, workflowId);
            if (dynamicSource.source !== null && dynamicSource.manifest.path !== null) {
                appendJson(zip, dynamicSource.manifest.path, dynamicSource.source);
            }
        }
        await zip.finalize();
        await completed;
        return {
            filename: input.filename,
            workflowCount: workflows.length,
            sessionRunCount: sessionRuns.length,
        };
    }

    private loadSessionRuns(traceId: string): Promise<Array<Record<string, unknown>>> {
        return this.dataSource.query(
            `WITH RECURSIVE "session_run_ids"("id") AS (
                SELECT "id" FROM "runs"
                WHERE "scopeId" = ? AND "workflowRunId" IS NULL
                UNION
                SELECT "child"."id" FROM "runs" AS "child"
                JOIN "session_run_ids" AS "parent" ON "child"."parentRunId" = "parent"."id"
                WHERE "child"."workflowRunId" IS NULL
            )
            SELECT "run".* FROM "runs" AS "run"
            JOIN "session_run_ids" ON "session_run_ids"."id" = "run"."id"
            ORDER BY "run"."id"`,
            [traceId],
        );
    }

    private loadWorkflowRunTree(
        rootWorkflowRunId: string,
    ): Promise<Array<Record<string, unknown>>> {
        return this.dataSource.query(
            `WITH RECURSIVE "selected_workflow_ids"("id") AS (
                SELECT "id" FROM "workflow_runs" WHERE "id" = ?
                UNION
                SELECT "relation"."childWorkflowRunId"
                FROM "workflow_run_relations" AS "relation"
                JOIN "selected_workflow_ids" AS "parent"
                  ON "parent"."id" = "relation"."parentWorkflowRunId"
            )
            SELECT "run".* FROM "workflow_runs" AS "run"
            JOIN "selected_workflow_ids" AS "selected" ON "selected"."id" = "run"."id"
            ORDER BY "run"."createdAt", "run"."id"`,
            [rootWorkflowRunId],
        );
    }

    private async loadWorkflowRelations(
        workflowRunIds: readonly string[],
    ): Promise<Array<Record<string, unknown>>> {
        if (workflowRunIds.length === 0) return [];
        const placeholders = workflowRunIds.map(() => '?').join(', ');
        return this.dataSource.query(
            `SELECT * FROM "workflow_run_relations"
             WHERE "parentWorkflowRunId" IN (${placeholders})
               AND "childWorkflowRunId" IN (${placeholders})
             ORDER BY "id"`,
            [...workflowRunIds, ...workflowRunIds],
        );
    }

    private plaintextRecord(row: Record<string, unknown>): Record<string, unknown> {
        const plaintext = plaintextExportValue(row);
        if (!isRecord(plaintext)) {
            throw new Error('Persisted trace row is not an object.');
        }
        return plaintext;
    }

    private async loadWorkflowCheckpointChain(
        workflowTraces: ReadonlyMap<string, WorkflowTraceTables>,
    ): Promise<Readonly<{
        rows: Array<Record<string, unknown>>;
        missingIds: string[];
    }>> {
        const rowsById = new Map<string, Record<string, unknown>>();
        const referencedIds = new Set<string>();
        const workflowIds = new Set(workflowTraces.keys());
        for (const tables of workflowTraces.values()) {
            for (const stepState of getTableRows(tables, 'workflow_step_states')) {
                const rawMetadata = stepState.metadataJson;
                if (typeof rawMetadata !== 'string') continue;
                const parsedMetadata = parseJsonDocument(rawMetadata);
                if (!parsedMetadata.ok) continue;
                const metadata = TraceStepMetadataSchema.parse(parsedMetadata.value);
                if (metadata.sessionRef) {
                    referencedIds.add(metadata.sessionRef);
                }
            }
            for (const row of getTableRows(tables, 'workflow_session_checkpoints')) {
                const checkpoint = TraceCheckpointSchema.parse(row);
                assertCheckpointExportScope(checkpoint, workflowIds);
                rowsById.set(checkpoint.id, row);
                referencedIds.add(checkpoint.id);
                if (
                    checkpoint.parentCheckpointId !== null
                    && checkpoint.parentCheckpointId !== undefined
                ) {
                    referencedIds.add(checkpoint.parentCheckpointId);
                }
            }
        }
        const missingIds: string[] = [];
        const pending = [...referencedIds];
        for (let index = 0; index < pending.length; index += 1) {
            const checkpointId = pending.at(index);
            if (checkpointId === undefined || rowsById.has(checkpointId)) continue;
            const rawRows = await this.dataSource.query<Array<Record<string, unknown>>>(
                'SELECT * FROM "workflow_session_checkpoints" WHERE "id" = ? LIMIT 1',
                [checkpointId],
            );
            const rawRow = rawRows.at(0);
            if (rawRow === undefined) {
                missingIds.push(checkpointId);
                continue;
            }
            const row = this.plaintextRecord(rawRow);
            const checkpoint = TraceCheckpointSchema.parse(row);
            if (checkpoint.id !== checkpointId) {
                throw new Error(`Workflow session checkpoint "${checkpointId}" lookup mismatched.`);
            }
            assertCheckpointExportScope(checkpoint, workflowIds);
            rowsById.set(checkpoint.id, row);
            if (
                checkpoint.parentCheckpointId !== null
                && checkpoint.parentCheckpointId !== undefined
                && !rowsById.has(checkpoint.parentCheckpointId)
            ) {
                pending.push(checkpoint.parentCheckpointId);
            }
        }
        return {
            rows: [...rowsById.values()].sort(compareCreatedAtThenId),
            missingIds: [...new Set(missingIds)].sort(),
        };
    }

    private async loadContinuationRevocations(
        continuationIds: readonly string[],
    ): Promise<Array<Record<string, unknown>>> {
        const revocations: Array<Record<string, unknown>> = [];
        const ids = [...new Set(continuationIds)];
        for (let offset = 0; offset < ids.length; offset += 500) {
            const batch = ids.slice(offset, offset + 500);
            const placeholders = batch.map(() => '?').join(', ');
            const rows = await this.dataSource.query<Array<Record<string, unknown>>>(
                `SELECT * FROM "llm_continuation_revocations"
                 WHERE "continuationId" IN (${placeholders})
                 ORDER BY "revokedAt", "continuationId"`,
                batch,
            );
            revocations.push(...rows.map((row) => this.plaintextRecord(row)));
        }
        return revocations.sort(compareCreatedAtThenId);
    }

    private async resolveDynamicWorkflowSource(
        workflow: z.infer<typeof WorkflowTraceRowSchema>,
    ): Promise<DynamicWorkflowSourceExport> {
        const definitionId = workflow.dynamicWorkflowDefinitionId ?? null;
        const dynamic = workflow.workflowSource === 'dynamic'
            || definitionId !== null;
        if (!dynamic) return unavailableDynamicSource('not_dynamic');
        if (definitionId === null) {
            return unavailableDynamicSource('unavailable_legacy');
        }
        const path = `workflows/${workflow.id}/dynamic-workflow-source.json`;

        try {
            const rawRows = await this.dataSource.query<unknown[]>(
                `SELECT "id", "sourceDigest", "sourceJson"
                 FROM "dynamic_workflow_definitions"
                 WHERE "id" = ?
                 LIMIT 1`,
                [definitionId],
            );
            const row = LegacyDynamicWorkflowRowSchema.safeParse(rawRows[0]);
            if (!row.success) return unavailableDynamicSource('unavailable_legacy');
            const source = DynamicWorkflowSourceSchema.parse(JSON.parse(row.data.sourceJson) as unknown);
            if (row.data.id !== definitionId || row.data.sourceDigest !== stableSha256(source)) {
                return unavailableDynamicSource('unavailable_legacy');
            }
            return availableDynamicSource(
                'available_legacy',
                path,
                source,
            );
        } catch {
            return unavailableDynamicSource('unavailable_legacy');
        }
    }

    private async workflowTraceTables(): Promise<string[]> {
        const rawTables = await this.dataSource.query<unknown[]>(
            `SELECT "name" FROM "sqlite_master"
             WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'
             ORDER BY "name"`,
        );
        const tables: string[] = [];
        for (const rawTable of rawTables) {
            const table = TraceTableSchema.parse(rawTable).name;
            if (table === 'workflow_runs' || table === 'llm_raw_trace_events') continue;
            const rawColumns = await this.dataSource.query<unknown[]>(`PRAGMA table_info("${table}")`);
            const columns = rawColumns.map((column) => TraceColumnSchema.parse(column).name);
            if (columns.includes('workflowRunId')) tables.push(table);
        }
        return tables;
    }
}

function plaintextExportValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => plaintextExportValue(item));
    }
    if (!isRecord(value) || value instanceof Date) return value;
    const plaintext: Record<string, unknown> = {};
    for (const [key, fieldValue] of Object.entries(value)) {
        if (typeof fieldValue === 'string' && key.endsWith('Json')) {
            const parsed = parseJsonDocument(fieldValue);
            plaintext[key] = !parsed.ok
                ? fieldValue
                : JSON.stringify(plaintextExportValue(parsed.value));
            continue;
        }
        plaintext[key] = plaintextExportValue(fieldValue);
    }
    return plaintext;
}

function parseJsonDocument(value: string): ParsedJsonDocument {
    try {
        return {ok: true, value: JSON.parse(value) as unknown};
    } catch {
        return {ok: false};
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPlaintextArchiveValue(value: unknown, location = 'archive'): void {
    if (Array.isArray(value)) {
        value.forEach((item, index) => {
            assertPlaintextArchiveValue(item, `${location}[${index}]`);
        });
        return;
    }
    if (typeof value === 'string') return;
    if (!isRecord(value) || value instanceof Date) return;
    for (const [key, nested] of Object.entries(value)) {
        if (typeof nested === 'string' && key.endsWith('Json')) {
            const parsed = parseJsonDocument(nested);
            if (parsed.ok) {
                assertPlaintextArchiveValue(parsed.value, `${location}.${key}`);
                continue;
            }
        }
        assertPlaintextArchiveValue(nested, `${location}.${key}`);
    }
}

function collectRunReferences(
    sessionRuns: readonly Record<string, unknown>[],
    workflowTraces: ReadonlyMap<string, WorkflowTraceTables>,
): Readonly<{runIds: number[]; continuationIds: string[]}> {
    const runIds = new Set<number>();
    const continuationIds = new Set<string>();
    const rows = [...sessionRuns];
    for (const tables of workflowTraces.values()) {
        rows.push(...getTableRows(tables, 'runs'));
    }
    for (const row of rows) {
        const run = TraceRunReferenceSchema.parse(row);
        runIds.add(run.id);
        if (run.sessionId !== null && run.sessionId !== undefined) {
            continuationIds.add(run.sessionId);
        }
    }
    return {
        runIds: [...runIds].sort((left, right) => left - right),
        continuationIds: [...continuationIds].sort(),
    };
}

function assertCheckpointExportScope(
    checkpoint: z.infer<typeof TraceCheckpointSchema>,
    workflowIds: ReadonlySet<string>,
): void {
    if (!workflowIds.has(checkpoint.workflowRunId)) {
        throw new Error(
            `Workflow session checkpoint "${checkpoint.id}" is outside the traced conversation.`,
        );
    }
}

function exportProviderSessions(
    records: readonly LlmContinuationForensicRecord[],
): ProviderSessionExport {
    const artifacts: ProviderSessionArtifact[] = [];
    const artifactPaths = new Set<string>();
    const continuations = records.map((record) => {
        if (record.state.state.kind !== 'executor_state') return record;
        const files = record.state.state.files.map((file) => {
            const relativePath = requireSafeProviderArtifactPath(file.path);
            const continuationPath = safeArchiveSegment(record.id);
            const artifactPath = `provider-sessions/${record.provider}/${continuationPath}/${relativePath}`;
            if (artifactPaths.has(artifactPath)) {
                throw new Error(`Duplicate provider session artifact path "${artifactPath}".`);
            }
            const content = decodeBase64(file.contentBase64, artifactPath);
            artifactPaths.add(artifactPath);
            artifacts.push({path: artifactPath, content});
            return {
                path: file.path,
                archivePath: artifactPath,
                bytes: content.byteLength,
                ...(file.mode === undefined ? {} : {mode: file.mode}),
            };
        });
        return {
            ...record,
            state: {
                ...record.state,
                state: {...record.state.state, files},
            },
        };
    });
    return {continuations, artifacts};
}

function requireSafeProviderArtifactPath(value: string): string {
    if (
        value.length === 0
        || Buffer.byteLength(value, 'utf8') > 1_024
        || value.startsWith('/')
        || value.includes('\\')
        || hasControlCharacters(value)
    ) {
        throw new Error('Provider session artifact path is unsafe.');
    }
    const segments = value.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
        throw new Error('Provider session artifact path is unsafe.');
    }
    return segments.join('/');
}

function safeArchiveSegment(value: string): string {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(value)) return value;
    const readable = value.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 80) || 'continuation';
    return `${readable}-${stableSha256(value).slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

function decodeBase64(value: string, path: string): Buffer {
    if (
        value.length % 4 !== 0
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
    ) {
        throw new Error(`Provider session artifact "${path}" has invalid base64 content.`);
    }
    const content = Buffer.from(value, 'base64');
    if (content.toString('base64') !== value) {
        throw new Error(`Provider session artifact "${path}" has non-canonical base64 content.`);
    }
    if (content.byteLength > 8 * 1024 * 1024) {
        throw new Error(`Provider session artifact "${path}" exceeds 8 MiB.`);
    }
    return content;
}

function describeRawTrace(
    events: readonly LlmRawTraceEvent[],
    cliArtifactCount: number,
    persistedToolCallCount: number,
    expectedRunIds: readonly number[],
): Readonly<{
    providerEventCount: number;
    providerExchangeCount: number;
    unmatchedProviderExchangeCount: number;
    toolEventCount: number;
    toolExchangeCount: number;
    unmatchedToolExchangeCount: number;
    unavailableToolPayloadCount: number;
    persistedToolCallCount: number;
    expectedRunCount: number;
    coveredRunCount: number;
    missingRunCount: number;
    completeness: 'complete' | 'partial' | 'partial_legacy' | 'cli_artifact';
}> {
    const providerRequests = new Set<string>();
    const providerTerminals = new Set<string>();
    const toolRequests = new Set<string>();
    const toolTerminals = new Set<string>();
    const coveredRunIds = new Set<number>();
    let providerEventCount = 0;
    let toolEventCount = 0;
    let unavailableToolPayloadCount = 0;
    for (const event of events) {
        if (
            event.runId !== null
            && (
                event.kind === 'run_context'
                || event.kind === 'provider_request'
                || event.kind === 'provider_response'
                || event.kind === 'provider_error'
            )
        ) {
            coveredRunIds.add(event.runId);
        }
        if (event.exchangeId === null) continue;
        if (event.kind === 'provider_request') {
            providerEventCount += 1;
            providerRequests.add(event.exchangeId);
        } else if (event.kind === 'provider_response' || event.kind === 'provider_error') {
            providerEventCount += 1;
            providerTerminals.add(event.exchangeId);
        } else if (event.kind === 'tool_request') {
            toolEventCount += 1;
            toolRequests.add(event.exchangeId);
        } else if (event.kind === 'tool_response' || event.kind === 'tool_error') {
            toolEventCount += 1;
            toolTerminals.add(event.exchangeId);
            if (containsSerializationUnavailableMarker(event.payload)) {
                unavailableToolPayloadCount += 1;
            }
        }
    }
    const unmatchedProvider = unmatchedExchangeIds(providerRequests, providerTerminals);
    const unmatchedTools = unmatchedExchangeIds(toolRequests, toolTerminals);
    const missingRunCount = new Set(expectedRunIds).size - [...new Set(expectedRunIds)].filter(
        (runId) => coveredRunIds.has(runId),
    ).length;
    const providerComplete = providerRequests.size > 0
        && unmatchedProvider.size === 0
        && missingRunCount === 0;
    const toolsComplete = unmatchedTools.size === 0
        && toolRequests.size >= persistedToolCallCount
        && unavailableToolPayloadCount === 0;
    const complete = providerComplete && toolsComplete;
    const hasRawEvents = providerEventCount > 0 || toolEventCount > 0;
    return {
        providerEventCount,
        providerExchangeCount: new Set([
            ...providerRequests,
            ...providerTerminals,
        ]).size,
        unmatchedProviderExchangeCount: unmatchedProvider.size,
        toolEventCount,
        toolExchangeCount: new Set([...toolRequests, ...toolTerminals]).size,
        unmatchedToolExchangeCount: unmatchedTools.size,
        unavailableToolPayloadCount,
        persistedToolCallCount,
        expectedRunCount: new Set(expectedRunIds).size,
        coveredRunCount: new Set(expectedRunIds.filter((runId) => coveredRunIds.has(runId))).size,
        missingRunCount,
        completeness: complete
            ? 'complete'
            : !hasRawEvents && cliArtifactCount > 0
                ? 'cli_artifact'
                : !hasRawEvents
                    ? 'partial_legacy'
                    : 'partial',
    };
}

function containsSerializationUnavailableMarker(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(containsSerializationUnavailableMarker);
    if (!isRecord(value)) return false;
    if (value.rawCaptureAvailability === 'unavailable') return true;
    if (
        value.unavailable === true
        && value.reason === 'serialization_aborted_before_snapshot'
    ) {
        return true;
    }
    return Object.values(value).some(containsSerializationUnavailableMarker);
}

function unmatchedExchangeIds(
    requests: ReadonlySet<string>,
    terminals: ReadonlySet<string>,
): Set<string> {
    const unmatched = new Set<string>();
    for (const exchangeId of requests) {
        if (!terminals.has(exchangeId)) unmatched.add(exchangeId);
    }
    for (const exchangeId of terminals) {
        if (!requests.has(exchangeId)) unmatched.add(exchangeId);
    }
    return unmatched;
}

function compareCreatedAtThenId(
    left: Record<string, unknown>,
    right: Record<string, unknown>,
): number {
    const byCreatedAt = stringSortValue(left.createdAt ?? left.revokedAt).localeCompare(
        stringSortValue(right.createdAt ?? right.revokedAt),
    );
    if (byCreatedAt !== 0) return byCreatedAt;
    return stringSortValue(left.id ?? left.continuationId).localeCompare(
        stringSortValue(right.id ?? right.continuationId),
    );
}

function getTableRows(
    tables: WorkflowTraceTables,
    table: string,
): Array<Record<string, unknown>> {
    const rows = tables[table];
    return Array.isArray(rows) ? rows : [];
}

function hasControlCharacters(value: string): boolean {
    for (const character of value) {
        const code = character.charCodeAt(0);
        if ((code >= 0 && code <= 31) || code === 127) {
            return true;
        }
    }
    return false;
}

function stringSortValue(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : '';
}

function requireMapValue<T>(values: ReadonlyMap<string, T>, id: string): T {
    const value = values.get(id);
    if (value === undefined) throw new Error(`Trace value "${id}" is missing.`);
    return value;
}

function appendJson(zip: archiver.Archiver, name: string, value: unknown): void {
    zip.append(`${JSON.stringify(value, null, 2)}\n`, {name});
}

function availableDynamicSource(
    availability: 'available_snapshot' | 'available_legacy',
    path: string,
    rawSource: unknown,
): DynamicWorkflowSourceExport {
    const source = DynamicWorkflowSourceSchema.parse(rawSource);
    return {
        manifest: DynamicWorkflowSourceManifestSchema.parse({
            availability,
            path,
            sourceDigest: stableSha256(source),
        }),
        source,
    };
}

function unavailableDynamicSource(
    availability: 'not_dynamic' | 'unavailable_legacy',
): DynamicWorkflowSourceExport {
    return {
        manifest: DynamicWorkflowSourceManifestSchema.parse({
            availability,
            path: null,
            sourceDigest: null,
        }),
        source: null,
    };
}

function requireDynamicSource(
    sources: ReadonlyMap<string, DynamicWorkflowSourceExport>,
    workflowId: string,
): DynamicWorkflowSourceExport {
    const source = sources.get(workflowId);
    if (source === undefined) {
        throw new Error(`Workflow trace source metadata is missing for "${workflowId}".`);
    }
    return source;
}

function safeFilenamePart(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 80);
}

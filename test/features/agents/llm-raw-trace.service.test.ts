import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {LlmRawTraceEventService} from '../../../src/features/agents/llm/raw-trace';
import {LlmRawTraceEventEntity} from '../../../src/platform/persistence/entities/llm-raw-trace-event.entity';
import {LlmRawTraceRepository} from '../../../src/platform/persistence/repositories/llm-raw-trace.repository';

void test('raw trace events stay lossless in plaintext JSON and list in append order', async () => {
    await withRawTrace(async ({dataSource, service}) => {
        const secretText = `secret:${'x'.repeat(100_000)}`;
        const context = await service.append({
            runId: 41,
            workflowRunId: null,
            exchangeId: null,
            kind: 'run_context',
            sessionId: null,
            provider: 'openai',
            model: 'gpt-test',
            runtime: 'api',
            payload: {secretText, nested: [null, true, 42, {z: 'last', a: 'first'}]},
        });
        const request = await service.append({
            runId: 41,
            workflowRunId: 'workflow-1',
            exchangeId: 'exchange-1',
            kind: 'provider_request',
            sessionId: 'session-1',
            provider: 'openai',
            model: 'gpt-test',
            runtime: 'api',
            payload: {body: {messages: [{role: 'user', content: secretText}]}, attempt: 1},
        });
        const response = await service.append({
            runId: 42,
            workflowRunId: 'workflow-1',
            exchangeId: 'exchange-1',
            kind: 'provider_response',
            sessionId: 'session-1',
            provider: 'openai',
            model: 'gpt-test',
            runtime: 'api',
            payload: {status: 200, body: {output: secretText}},
        });

        assert.ok(context.id < request.id && request.id < response.id);
        const stored = await dataSource.getRepository(LlmRawTraceEventEntity).find({
            order: {id: 'ASC'},
        });
        assert.equal(stored.length, 3);
        for (const row of stored) {
            assert.equal(typeof row.payloadJson, 'string');
            assert.equal(row.payloadJson.includes(secretText), true);
        }
        assert.deepEqual(
            JSON.parse(stored[0].payloadJson) as unknown,
            context.payload,
        );

        const byRun = await service.list({runIds: [41]});
        assert.deepEqual(byRun.map(({id}) => id), [context.id, request.id]);
        assert.equal((byRun[0].payload as {secretText: string}).secretText, secretText);

        const byWorkflow = await service.list({workflowRunIds: ['workflow-1']});
        assert.deepEqual(byWorkflow.map(({id}) => id), [request.id, response.id]);
        assert.equal(
            ((byWorkflow[1].payload as {body: {output: string}}).body.output),
            secretText,
        );

        const combined = await service.list({
            runIds: [41, 41],
            workflowRunIds: ['workflow-1', 'workflow-1'],
        });
        assert.deepEqual(combined.map(({id}) => id), [context.id, request.id, response.id]);
    });
});

void test('raw trace validation rejects uncorrelated events and stores plaintext JSON', async () => {
    await withRawTrace(async ({dataSource, service}) => {
        await assert.rejects(
            service.append({
                runId: 1,
                workflowRunId: null,
                exchangeId: null,
                kind: 'provider_request',
                sessionId: null,
                provider: null,
                model: null,
                runtime: null,
                payload: {request: true},
            }),
            /exchangeId is required/u,
        );
        await assert.rejects(
            service.append({
                runId: null,
                workflowRunId: null,
                exchangeId: null,
                kind: 'run_context',
                sessionId: null,
                provider: null,
                model: null,
                runtime: null,
                payload: {},
            }),
            /At least one of runId or workflowRunId is required/u,
        );
        await assert.rejects(service.list({}), /At least one runId or workflowRunId is required/u);

        await dataSource.query(
            `INSERT INTO "llm_raw_trace_events"
                ("runId", "workflowRunId", "exchangeId", "kind", "payloadJson")
             VALUES (?, ?, ?, ?, ?)`,
            [1, null, null, 'run_context', '{"plaintext":true}'],
        );
        assert.equal(await dataSource.getRepository(LlmRawTraceEventEntity).count(), 1);
    });
});

void test('raw trace cleanup purges oldest expired events in bounded batches', async () => {
    await withRawTrace(async ({dataSource, service}) => {
        const first = await appendContext(service, 1);
        const second = await appendContext(service, 2);
        const current = await appendContext(service, 3);
        const cutoff = new Date('2026-08-01T00:00:00.000Z');
        await dataSource.getRepository(LlmRawTraceEventEntity).update(
            {id: first.id},
            {createdAt: new Date('2026-07-01T00:00:00.000Z')},
        );
        await dataSource.getRepository(LlmRawTraceEventEntity).update(
            {id: second.id},
            {createdAt: cutoff},
        );
        await dataSource.getRepository(LlmRawTraceEventEntity).update(
            {id: current.id},
            {createdAt: new Date('2026-08-01T00:00:00.001Z')},
        );

        assert.equal(await service.purgeBefore({cutoff, limit: 1}), 1);
        assert.deepEqual(
            (await dataSource.getRepository(LlmRawTraceEventEntity).find({order: {id: 'ASC'}}))
                .map(({id}) => id),
            [second.id, current.id],
        );
        assert.equal(await service.purgeBefore({cutoff, limit: 1}), 1);
        assert.equal(await service.purgeBefore({cutoff, limit: 1}), 0);
        assert.deepEqual(
            (await dataSource.getRepository(LlmRawTraceEventEntity).find()).map(({id}) => id),
            [current.id],
        );
    });
});

async function withRawTrace(
    run: (harness: {
        dataSource: DataSource;
        service: LlmRawTraceEventService;
    }) => Promise<void>,
): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [LlmRawTraceEventEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    try {
        const repository = new LlmRawTraceRepository(
            dataSource.getRepository(LlmRawTraceEventEntity),
        );
        const service = new LlmRawTraceEventService(repository);
        await run({dataSource, service});
    } finally {
        await dataSource.destroy();
    }
}

function appendContext(service: LlmRawTraceEventService, runId: number) {
    return service.append({
        runId,
        workflowRunId: null,
        exchangeId: null,
        kind: 'run_context',
        sessionId: null,
        provider: 'openai',
        model: 'gpt-test',
        runtime: 'api',
        payload: {runId},
    });
}

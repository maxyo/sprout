import type {INestApplication} from '@nestjs/common';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {PanelConversationTurnEntity} from '../../src/features/panel/analytics/panel-usage.entity';
import {PanelMemoryEditingService} from '../../src/features/panel/editing/panel-memory-editing.service';
import {MemoryHistoryService} from '../../src/features/memory/history/memory-history.service';
import {MemoryHistoryAttributionSchema, withMemoryHistoryContext} from '../../src/features/memory/history/memory-history.contracts';

export async function seedPanelVisualFixture(app: INestApplication): Promise<{conversationId: string; recordId: string}> {
    const database = app.get(DataSource);
    const editor = app.get(PanelMemoryEditingService);
    const history = app.get(MemoryHistoryService);
    const teamId = 'local-a';
    const userId = 'local-a-admin';
    const conversationId = 'local-panel-demo';
    const messageId = 'local-panel-demo-message';
    await database.getRepository(PanelConversationTurnEntity).save({id: messageId, conversationId,
        channel: 'slack', channelId: 'demo-channel', threadId: 'demo-thread', tenantId: null, userId, teamId,
        kind: 'user_messages', status: 'completed', stage: 'completed', attempts: 1, agentRunId: null, sessionId: null,
        messageText: 'Синтетический пример: подготовь план выпуска и сохрани время проверки.',
        responseText: 'План сохранён. Перед выпуском проверим результат и ответственного.', errorCode: null, errorMessage: null,
        createdAt: new Date(), finishedAt: new Date(), expiresAt: new Date(Date.now() + 365 * 86_400_000)});
    const attribution = MemoryHistoryAttributionSchema.parse({conversationKey: conversationId, messageId, userId,
        agentId: 'demo-assistant', channel: 'slack', threadId: 'demo-thread'});
    const historyContext = {attributions: [attribution], stage: 'human' as const, source: 'human_explicit'};
    const created = await withMemoryHistoryContext(historyContext, () => editor.mutate({operation: 'remember', teamId,
        input: {candidates: [
            {ref: 'release', entity: 'Note', data: {title: 'План выпуска', body: 'Выпускаем после проверки в 11:00.', category: 'fact', tags: ['synthetic-fixture']}, attribute: 'План выпуска', subject: {kind: 'team'}, relations: []},
            {ref: 'check', entity: 'Note', data: {title: 'Проверка перед выпуском', body: 'Ответственный проверяет smoke-сценарий и журнал ошибок.', category: 'fact', tags: ['synthetic-fixture']}, attribute: 'Проверка выпуска', subject: {kind: 'team'},
                relations: [{relation: 'mentions', direction: 'out', target: {candidateRef: 'release'}}]},
        ]}}, userId));
    const entries = z.object({entries: z.array(z.object({id: z.string(), version: z.number()})).min(2)}).parse(created.result).entries;
    const release = entries[0];
    await withMemoryHistoryContext({attributions: [attribution], source: 'synthetic_fixture'}, () => history.recordToolDelivery(
        {teamId, userId, scopeId: conversationId, agentName: 'demo-assistant'}, 'memory_recall',
        {hits: [{entity: 'Note', id: release.id, data: {title: 'План выпуска', body: 'Выпускаем после проверки в 11:00.'}}]}, 'fixture-delivery'));
    const corrected = await withMemoryHistoryContext(historyContext, () => editor.mutate({operation: 'correct', teamId,
        input: {entity: 'Note', id: release.id, expectedVersion: release.version, data: {body: 'Время проверки перенесено на 12:00.'}, reason: 'changed', relations: []}}, userId));
    const current = z.object({entry: z.object({id: z.string()})}).parse(corrected.result).entry;
    await withMemoryHistoryContext(historyContext, () => editor.mutate({operation: 'remember', teamId, input: {candidates: [
        {ref: 'rollback', entity: 'Note', data: {title: 'Порядок отката', body: 'При ошибке проверки остановить выпуск и сохранить диагностику.', category: 'fact', tags: ['synthetic-fixture']}, attribute: 'Порядок отката', subject: {kind: 'team'},
            relations: [{relation: 'mentions', direction: 'out', target: {entity: 'Note', id: current.id}},
                {relation: 'mentions', direction: 'out', target: {entity: 'Note', id: entries[1].id}}]},
    ]}}, userId));
    await history.project();
    return {conversationId, recordId: entries[1].id};
}

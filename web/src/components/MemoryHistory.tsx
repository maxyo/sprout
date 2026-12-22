import {useState} from 'react';
import {Link} from 'react-router-dom';
import {useQuery} from '@tanstack/react-query';
import {z} from 'zod';
import {getPanelMemoryHistory, getPanelMemorySnapshot, getPanelMemoryFormationHistory, panelListTeams} from '../api/generated/panel';
import {GetPanelMemoryDetail200} from '../api/generated/models/getPanelMemoryDetail200.zod';
import {Alert, Button, Card, Drawer, Input, Pagination, Select, Space, Table, Tag, Timeline} from '../ui';
import {DataState, JsonView, formatDate} from './common';
import {usePanelSession} from '../App';

type Query = Parameters<typeof getPanelMemoryHistory>[0];
type Event = Awaited<ReturnType<typeof getPanelMemoryHistory>>['items'][number];
const OPERATIONS = {created: 'Создана', changed: 'Изменена', used: 'Передана агенту', deleted: 'Удалена',
    relation_added: 'Добавлена связь', relation_changed: 'Изменена связь', relation_removed: 'Удалена связь'} as const;
const STAGES = {context_preparation: 'Подготовка контекста', tool_delivery: 'Ответ инструмента памяти', workflow_step: 'Шаг workflow', subagent: 'Подагент', extraction: 'Извлечение', reconciliation: 'Сверка', consolidation: 'Объединение', publication: 'Публикация', human: 'Участник команды', projection: 'Проекция события'} as const;
const SOURCES: Record<string, string> = {human_explicit: 'Участник команды', agent_explicit: 'Запись агента', formation_auto: 'Фоновая обработка', context_preparation: 'Подготовка контекста', tool_delivery: 'Ответ инструмента', workflow: 'Workflow', projection: 'Проекция события', system: 'Система', synthetic_fixture: 'Синтетический пример'};
const PHASE_STATUS: Record<string, string> = {pending: 'ожидает', running: 'выполняется', completed: 'завершён', failed: 'ошибка', skipped: 'пропущен'};
const STAGE_LABELS: Partial<Record<string, string>> = STAGES;
const operationLabel = (event: Event): string => event.operation === 'used' && event.stage === 'workflow_step'
    ? 'Передана шагу workflow' : OPERATIONS[event.operation];
const SnapshotNodeSchema = GetPanelMemoryDetail200.shape.node;
const ChangeSnapshotSchema = z.strictObject({version: z.literal(2), kind: z.literal('memory_change'),
    before: SnapshotNodeSchema, after: SnapshotNodeSchema}).refine(value => value.before !== null || value.after !== null);
type SnapshotNode = z.infer<typeof SnapshotNodeSchema>;
const SnapshotEdgeSchema = z.strictObject({relation: z.string(), id: z.string(),
    from: z.strictObject({entity: z.string(), id: z.string()}), to: z.strictObject({entity: z.string(), id: z.string()}),
    data: z.record(z.string(), z.json()), revision: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    createdAt: z.string(), updatedAt: z.string(), validFrom: z.string().nullable(), validTo: z.string().nullable(), deletedAt: z.string().nullable()});
const RelationSnapshotSchema = z.strictObject({version: z.literal(3), kind: z.literal('memory_relation_change'),
    before: SnapshotEdgeSchema.nullable(), after: SnapshotEdgeSchema.nullable()}).refine(value => value.before !== null || value.after !== null);

function RelationSnapshotSide({side, edge}: {side: 'before' | 'after'; edge: z.infer<typeof SnapshotEdgeSchema> | null}) {
    return <section aria-label={side === 'before' ? 'Связь до изменения' : 'Связь после изменения'} style={{minWidth: 0}}>
        <h3>{side === 'before' ? 'До' : 'После'}</h3>
        {edge === null ? <p className="muted">{side === 'before' ? 'Связь ещё не существовала.' : 'Связь удалена.'}</p>
            : <><p>{edge.from.entity} · {edge.from.id} → {edge.relation} → {edge.to.entity} · {edge.to.id}</p>
                <JsonView value={edge.data}/><details><summary>Свойства сохранённой связи</summary>
                    <JsonView value={{id: edge.id, revision: edge.revision, createdAt: edge.createdAt, updatedAt: edge.updatedAt,
                        validFrom: edge.validFrom, validTo: edge.validTo, deletedAt: edge.deletedAt}}/>
                </details></>}
    </section>;
}

function SnapshotSide({side, node}: {side: 'before' | 'after'; node: SnapshotNode | undefined}) {
    return <section aria-label={side === 'before' ? 'До изменения' : 'После изменения'} style={{minWidth: 0}}>
        <h3>{side === 'before' ? 'До' : 'После'}</h3>
        {node === undefined ? <p className="muted">Версия не сохранена в старом формате.</p> : node === null
            ? <p className="muted">{side === 'before' ? 'Запись ещё не существовала.' : 'Запись удалена.'}</p>
            : <><p className="small muted">{node.entity} · версия {node.version} · {node.id}</p><JsonView value={node.data}/>
                <details><summary>Свойства сохранённой версии</summary><JsonView value={{system: node.system, createdAt: node.createdAt, updatedAt: node.updatedAt}}/></details></>}
    </section>;
}

function SnapshotContent({event, payload}: {event: Event; payload: unknown}) {
    if (event.operation === 'used') return <JsonView value={payload}/>;
    const relation = RelationSnapshotSchema.safeParse(payload);
    if (relation.success) return <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 24}}>
        <RelationSnapshotSide side="before" edge={relation.data.before}/><RelationSnapshotSide side="after" edge={relation.data.after}/>
    </div>;
    const change = ChangeSnapshotSchema.safeParse(payload);
    if (change.success) return <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 24}}>
        <SnapshotSide side="before" node={change.data.before}/><SnapshotSide side="after" node={change.data.after}/>
    </div>;
    const legacy = SnapshotNodeSchema.safeParse(payload);
    return <><Alert type="warning" title="Старый односторонний снимок" description="Этот формат не сохранял обе версии записи. Отсутствующая версия недоступна и не восстанавливается из текущей памяти."/>
        {legacy.success && legacy.data !== null ? <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 24}}>
            <SnapshotSide side="before" node={event.operation === 'deleted' ? legacy.data : undefined}/>
            <SnapshotSide side="after" node={event.operation === 'deleted' ? undefined : legacy.data}/>
        </div> : <JsonView value={payload}/>}</>;
}

export function MemoryHistory({conversationKey, runId, initialTeamId, messageIds = []}: {
    conversationKey?: string; runId?: number; initialTeamId?: string; messageIds?: string[];
}) {
    const principal = usePanelSession();
    const [teamId, setTeamId] = useState(initialTeamId ?? principal.user.teamId);
    const [page, setPage] = useState(1);
    const [formationPage, setFormationPage] = useState(1);
    const [filters, setFilters] = useState<Partial<Query>>({});
    const [selected, setSelected] = useState<Event | null>(null);
    const teams = useQuery({queryKey: ['panel-teams'], queryFn: () => panelListTeams(), enabled: principal.user.role === 'admin'});
    const query = {teamId, conversationKey, runId, ...filters, limit: 50, offset: (page - 1) * 50};
    const events = useQuery({queryKey: ['memory-history', query], queryFn: () => getPanelMemoryHistory(query), refetchInterval: 5000});
    const formation = useQuery({queryKey: ['memory-formation-history', teamId, conversationKey, runId, formationPage], queryFn: () => getPanelMemoryFormationHistory({teamId, conversationKey, runId, limit: 20, offset: (formationPage - 1) * 20}), refetchInterval: 5000});
    const snapshot = useQuery({queryKey: ['memory-snapshot', teamId, selected?.snapshotId], queryFn: () => getPanelMemorySnapshot(encodeURIComponent(selected?.snapshotId ?? ''), {teamId}), enabled: selected?.snapshotId !== null && selected !== null});
    const setFilter = <K extends keyof Query>(key: K, value: Query[K]): void => {setPage(1); setFilters(current => ({...current, [key]: value}));};
    return <>
        <Card title="Память разговора">
            <p className="muted">Здесь показаны данные, фактически переданные агенту или шагу workflow, и подтверждённые изменения памяти. Передача шагу отдельно отмечена и не означает передачу агенту. Исторические снимки сохраняются 365 дней.</p>
            <Space wrap style={{marginBottom: 16}}>
                {principal.user.role === 'admin' && <Select aria-label="Команда истории памяти" value={teamId} style={{width: 200}} options={teams.data?.items.map(team => ({value: team.teamId, label: team.name}))} onChange={value => {setTeamId(value); setPage(1); setFormationPage(1); setSelected(null);}}/>}
                <Select allowClear aria-label="Операция памяти" placeholder="Все операции" style={{width: 180}} options={Object.entries(OPERATIONS).map(([value, label]) => ({value, label: value === 'used' ? 'Передача памяти' : label}))} onChange={(value: Query['operation']) => {setFilter('operation', value);}}/>
                <Select allowClear aria-label="Этап работы с памятью" placeholder="Все этапы" style={{width: 230}} options={Object.entries(STAGES).map(([value, label]) => ({value, label}))} onChange={(value: Query['stage']) => {setFilter('stage', value);}}/>
                <Input.Search aria-label="Тип записи памяти" placeholder="Тип записи, например Note" onSearch={value => {setFilter('entity', value || undefined);}} style={{width: 230}}/>
                <Input.Search aria-label="Агент истории памяти" placeholder="Агент" onSearch={value => {setFilter('agentId', value || undefined);}} style={{width: 170}}/>
                {!!messageIds.length && <Select allowClear showSearch aria-label="Сообщение истории памяти" placeholder="Все сообщения" style={{width: 230}} options={messageIds.map(value => ({value, label: value}))} onChange={(value: string | undefined) => {setFilter('messageId', value);}}/>}
                <Input.Search aria-label="Шаг workflow истории памяти" placeholder="Шаг workflow" onSearch={value => {setFilter('workflowStepId', value || undefined);}} style={{width: 200}}/>
            </Space>
            {events.data?.coverage.startedAt ? <p className="small muted">Учёт с {formatDate(events.data.coverage.startedAt)}. Более ранние события недоступны.</p> : <Alert type="info" title="Исторических данных пока нет" description="События до включения нового учёта не восстанавливаются из текущей памяти."/>}
            <DataState loading={events.isPending} error={events.error} empty={!events.data?.items.length}>
                <Timeline items={events.data?.items.map(event => ({key: event.eventId, color: event.operation === 'used' ? 'blue' : event.operation === 'deleted' ? 'red' : 'green', content: <>
                    <strong>{operationLabel(event)} · {event.entity}</strong> <Tag>{STAGES[event.stage]}</Tag>
                    <div className="small muted">{formatDate(event.occurredAt)} · {SOURCES[event.source] ?? event.source} · {event.recordId}</div>
                    <Space wrap>{event.attributions.map((attribution, index) => <span key={index} className="small">
                        {attribution.agentId && <Tag>{attribution.agentId}</Tag>}{attribution.runId !== null && <span>Запуск агента {attribution.runId} · </span>}
                        {attribution.userId && <span>Участник: {attribution.userId} · </span>}
                        {attribution.workflowRunId && <Link to={`/workflows/runs/${encodeURIComponent(attribution.workflowRunId)}`}>Запуск {attribution.workflowStepId ? `· ${attribution.workflowStepId}` : ''}</Link>}
                        {attribution.messageId && <a href={`#message-${encodeURIComponent(attribution.messageId)}`}> · Сообщение</a>}
                    </span>)}</Space>
                    <div><Button type="link" onClick={() => {setSelected(event);}}>Исторический снимок</Button><Link to={`/memory?team=${encodeURIComponent(teamId)}&entity=${encodeURIComponent(event.entity)}&record=${encodeURIComponent(event.recordId)}`}>Текущая версия</Link></div>
                </>}))}/>
                <Pagination current={page} pageSize={50} total={events.data?.total} onChange={setPage} showSizeChanger={false} hideOnSinglePage/>
            </DataState>
        </Card>
        <Card title="Фоновая обработка памяти" style={{marginTop: 16}}>
            <DataState loading={formation.isPending} error={formation.error} empty={!formation.data?.items.length}>
                <Table size="small" rowKey="jobId" dataSource={formation.data?.items} pagination={false} columns={[
                    {title: 'Операция', dataIndex: 'jobKind', render: (value: string) => ({formation: 'Формирование', consolidation: 'Объединение'}[value] ?? value)}, {title: 'Агент', dataIndex: 'agentId'},
                    {title: 'Состояние', dataIndex: 'status', render: (status: string) => <Tag color={status === 'pending' ? 'processing' : status === 'failed' ? 'error' : 'default'}>{{pending: 'Выполняется', completed: 'Завершена', failed: 'Ошибка', unavailable: 'Нет данных'}[status] ?? status}</Tag>},
                    {title: 'Этапы', render: (_, job) => job.phases.map(phase => `${STAGE_LABELS[phase.phase] ?? phase.phase}: ${PHASE_STATUS[phase.status] ?? phase.status}`).join(' · ') || 'Нет подробных данных'},
                    {title: 'Обновлено', dataIndex: 'updatedAt', render: (value: string) => formatDate(value)},
                    {title: 'Исходные запуски агента', render: (_, job) => job.sourceRunIds.join(', ')},
                    {title: 'История записей', dataIndex: 'historyStatus', render: value => value === 'available' ? 'Доступна' : 'Недоступна для старого формата'},
                ]}/>
                <Pagination current={formationPage} pageSize={20} total={formation.data?.total} onChange={setFormationPage} showSizeChanger={false} hideOnSinglePage/>
            </DataState>
        </Card>
        <Drawer title="Исторический снимок памяти" open={selected !== null} onClose={() => {setSelected(null);}} size={1040}>
            {selected && <><p>{operationLabel(selected)} · {STAGES[selected.stage]} · {formatDate(selected.occurredAt)}</p>
                <Alert type="info" title="Сохранённые данные на момент события" description={selected.operation === 'used'
                    ? selected.stage === 'workflow_step' ? 'Это результат инструмента, переданный шагу workflow. Передача его полей агенту учитывается отдельно.' : 'Это содержимое, фактически переданное агенту. Передача не доказывает его влияние на ответ.'
                    : 'Это версии до и после подтверждённого изменения. Актуальная версия открывается отдельно.'}/>
                {selected.snapshotId === null ? <Alert type="warning" title="Снимок недоступен" description="Старый формат события не сохранял содержимое. Текущая запись не подставляется вместо истории."/> : <DataState loading={snapshot.isPending} error={snapshot.error}>
                    {snapshot.data?.status === 'available' ? <SnapshotContent event={selected} payload={snapshot.data.payload}/> : <Alert type="warning" title="Снимок недоступен" description="Истёк срок хранения либо исходный снимок недоступен."/>}
                </DataState>}
            </>}
        </Drawer>
    </>;
}

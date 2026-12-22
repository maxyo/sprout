import {useMemo, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {EditOutlined, PlusOutlined, ReloadOutlined} from '@ant-design/icons';
import {z} from 'zod';
import {getPanelMemoryAudit, getPanelMemoryDetail, listPanelMemory, mutatePanelMemory, panelListTeams} from '../api/generated/panel';
import {GetPanelMemoryDetail200} from '../api/generated/models/getPanelMemoryDetail200.zod';
import {Alert, Button, Card, Descriptions, Drawer, Input, Modal, Popconfirm, Select, Space, Table, Tabs, Tag, Timeline} from '../ui';
import {DataState, JsonView, PageHeading, formatDate} from '../components/common';
import {MemoryGraph, memoryNodeLabel, type MemoryGraphNode} from '../components/MemoryGraph';
import {SchemaForm} from '../components/SchemaForm';
import {usePanelSession} from '../App';

type MemoryNode = NonNullable<Awaited<ReturnType<typeof getPanelMemoryDetail>>['node']>;
type Mutation = Parameters<typeof mutatePanelMemory>[0];
const CatalogSchema = z.object({entities: z.array(z.object({entity: z.string(), description: z.string(), identity: z.unknown(), schema: z.record(z.string(), z.unknown())})), relations: z.array(z.object({relation: z.string(), description: z.string(), from: z.array(z.string()), to: z.array(z.string())}))});
const SOURCE_LABELS: Partial<Record<string, string>> = {human_explicit: 'Участник команды', agent_explicit: 'Агент · явная запись', workflow: 'Workflow', formation_auto: 'Автоматическое наблюдение', projection: 'Проекция события', system: 'Система', user_message: 'Сообщение пользователя'};
const OPERATION_LABELS: Partial<Record<string, string>> = {'memory.remember': 'Добавление записи', 'memory.correct': 'Исправление', 'memory.forget': 'Удаление из актуальной памяти', 'memory.adopt': 'Принятие участником'};

export default function MemoryPage() {
    const session = usePanelSession();
    const [search, setSearch] = useSearchParams();
    const teamId = search.get('team') ?? session.user.teamId;
    const entity = search.get('entity') ?? undefined;
    const query = search.get('q') ?? '';
    const tab = search.get('tab') ?? 'records';
    const [selected, setSelected] = useState<MemoryGraphNode | null>(() => search.get('record') && entity ? {id: search.get('record') ?? '', entity, data: {}} : null);
    const [editing, setEditing] = useState<MemoryNode | null>(null);
    const [creating, setCreating] = useState(false);
    const [createEntity, setCreateEntity] = useState('');
    const [reason, setReason] = useState<'changed' | 'wrong'>('changed');
    const [checkpoint, setCheckpoint] = useState('');
    const [asOf, setAsOf] = useState('');
    const cache = useQueryClient();
    const setFilter = (key: string, value: string) => {const next = new URLSearchParams(search); if (value) next.set(key, value); else next.delete(key); setSearch(next);};
    const teams = useQuery({queryKey: ['panel-teams'], queryFn: () => panelListTeams()});
    const memory = useQuery({queryKey: ['memory', teamId, entity, query, asOf], queryFn: async () => {
        const response = await listPanelMemory({teamId, entity, query: asOf ? undefined : query || undefined, limit: 200, asOf: asOf || undefined});
        return {items: response.items.map(item => GetPanelMemoryDetail200.parse({node: item, neighbors: []}).node).filter((node): node is MemoryNode => node !== null), catalog: response.catalog};
    }});
    const catalog = useQuery({queryKey: ['memory-catalog', teamId], queryFn: async () => CatalogSchema.parse((await listPanelMemory({teamId, limit: 1, includeCatalog: 'true'})).catalog)});
    const detail = useQuery({queryKey: ['memory-detail', teamId, selected?.entity, selected?.id], queryFn: () => getPanelMemoryDetail({teamId, entity: selected?.entity ?? '', id: selected?.id ?? ''}), enabled: selected !== null && !asOf});
    const audit = useQuery({queryKey: ['memory-audit', teamId], queryFn: () => getPanelMemoryAudit({teamId}), enabled: tab === 'history' || selected !== null});
    const mutation = useMutation({mutationFn: (input: Mutation) => mutatePanelMemory(input), onSuccess: async () => {
        setEditing(null); setCreating(false);
        await Promise.all([cache.invalidateQueries({queryKey: ['memory']}), cache.invalidateQueries({queryKey: ['memory-detail']}), cache.invalidateQueries({queryKey: ['memory-audit']})]);
    }});
    const rows = useMemo(() => memory.data?.items ?? [], [memory.data]);
    const node = asOf ? rows.find(item => item.id === selected?.id && item.entity === selected.entity) : detail.data?.node;
    const schemas = catalog.data?.entities ?? [];
    const options = schemas.map(item => ({value: item.entity, label: item.entity}));
    const selectedSchema = schemas.find(item => item.entity === (editing?.entity ?? createEntity));
    const formSchema = useMemo(() => {
        if (!selectedSchema) return null;
        const {$schema: _dialect, ...schema} = selectedSchema.schema;
        return schema;
    }, [selectedSchema]);
    const graphNodes = useMemo(() => rows.map(item => ({entity: item.entity, id: item.id, data: item.data})), [rows]);
    const immutable = node?.entity === 'Person' || node?.entity === 'Team';
    const pendingProposal = node && (node.entity === 'OperatingRule' || node.entity === 'Preference') && node.system.reviewState === 'proposed';
    const resetScope = (team: string) => {setSelected(null); setEditing(null); setCreating(false); setAsOf(''); setCheckpoint(''); mutation.reset(); setFilter('team', team);};
    const actionError = mutation.error;
    return <>
        <PageHeading eyebrow="Память / Команды" title="Знания компании" description="Факты, договорённости и связи, которыми пользуются агенты. Изменения сохраняют имя автора и историю происхождения." actions={<Button type="primary" icon={<PlusOutlined aria-hidden="true"/>} disabled={Boolean(asOf) || !schemas.length} onClick={() => {mutation.reset(); setCreateEntity(entity ?? options.find(option => option.value === 'Note')?.value ?? options.at(0)?.value ?? ''); setCreating(true);}}>Добавить запись</Button>}/>
        <Card style={{marginBottom: 20}}><Space wrap><label htmlFor="memory-team">Команда</label><Select id="memory-team" aria-label="Команда памяти" style={{minWidth: 200}} value={teamId} loading={teams.isPending} options={teams.data?.items.map(team => ({value: team.teamId, label: team.name}))} onChange={resetScope}/><Select aria-label="Тип записи" allowClear placeholder="Все типы" style={{minWidth: 160}} value={entity} options={options} onChange={(value: string | undefined) => {setFilter('entity', value ?? '');}}/><Input.Search aria-label="Поиск памяти" placeholder="Найти факт или договорённость" defaultValue={query} disabled={Boolean(asOf)} onSearch={value => {setFilter('q', value);}} style={{width: 280}}/><Button aria-label="Обновить память" icon={<ReloadOutlined/>} onClick={() => {void memory.refetch();}}/></Space>{teams.error && <Alert type="error" title={teams.error.message}/>}</Card>
        {catalog.error && <Alert type="error" title="Не удалось загрузить типы памяти" description={catalog.error.message}/>}
        {actionError && <Alert type="error" showIcon title="Изменение не применено" description={<>{actionError.message} <Button type="link" onClick={() => {mutation.reset(); setEditing(null); void memory.refetch(); void detail.refetch();}}>Загрузить актуальную версию</Button></>} style={{marginBottom: 16}}/>}
        {mutation.isSuccess && <Alert type="success" title="Изменение сохранено" description={`Запись аудита: ${mutation.data.auditId}`} closable style={{marginBottom: 16}}/>}
        {asOf && <Alert type="info" title="Снимок записанной памяти" description={asOf} action={<Button onClick={() => {setAsOf(''); setSelected(null);}}>Вернуться к актуальной памяти</Button>} style={{marginBottom: 16}}/>}
        <Tabs activeKey={tab} onChange={value => {setFilter('tab', value);}} items={[
            {key: 'records', label: 'Записи', children: <DataState loading={memory.isPending} error={memory.error}><Card><div className="section-head"><h2>Записи команды</h2><span className="muted small">Показано {rows.length} · максимум 200</span></div><Table rowKey={item => `${item.entity}:${item.id}`} dataSource={rows} size="middle" pagination={{pageSize: 20}} scroll={{x: 780}} columns={[
                {title: 'Запись', render: (_, item) => <Button type="link" style={{padding: 0, textAlign: 'left', whiteSpace: 'normal'}} onClick={() => {setSelected(item);}}>{memoryNodeLabel(item)}</Button>},
                {title: 'Тип', dataIndex: 'entity', render: (value: string) => <Tag>{value}</Tag>},
                {title: 'Источник', render: (_, item) => SOURCE_LABELS[item.system.sourceKind ?? ''] ?? item.system.sourceKind ?? '—'},
                {title: 'Статус', render: (_, item) => <Tag color={item.system.reviewState === 'proposed' ? 'warning' : 'default'}>{item.system.reviewState === 'proposed' ? 'Предложение' : item.system.lifecycleState === 'active' ? 'Актуальна' : item.system.lifecycleState}</Tag>},
                {title: 'Версия', dataIndex: 'version', width: 85}, {title: 'Обновлена', dataIndex: 'updatedAt', render: (value: string) => formatDate(value)},
            ]}/></Card></DataState>},
            {key: 'graph', label: 'Граф связей', children: <DataState loading={memory.isPending} error={memory.error}>{selected && <Button style={{marginBottom: 12}} onClick={() => {setFilter('tab', 'records');}}>Открыть выбранную запись</Button>}<MemoryGraph scopeKey={`${teamId}:${asOf}`} truncated={detail.data?.truncated} nodes={graphNodes} selected={node ?? selected} neighbors={detail.data?.neighbors} onSelect={setSelected}/></DataState>},
            {key: 'history', label: 'История изменений', children: <><Card title="Изменения участников"><DataState loading={audit.isPending} error={audit.error} empty={!audit.data?.items.length}><Timeline items={audit.data?.items.map(item => ({key: item.id, color: item.status === 'completed' ? 'green' : item.status === 'failed' ? 'red' : 'orange', content: <><strong>{OPERATION_LABELS[item.operation] ?? item.operation}</strong><div>{item.actorUserId} · {formatDate(item.createdAt)} · <Tag>{item.status}</Tag></div><span className="muted small">{item.target}</span></>}))}/></DataState><p className="muted small">Последние 100 действий в выбранной команде. Изменения агентов сохраняются в происхождении записей и записанных снимках памяти.</p></Card><Card title="Открыть записанный снимок" style={{marginTop: 16}}><p>Укажите сохранённую контрольную точку TypeGraph. Доступно, если в Sprout включена история памяти.</p><Space.Compact style={{width: '100%'}}><Input aria-label="Контрольная точка памяти" placeholder="r1:0000000000000001:2026-09-06T10:00:00.000Z" value={checkpoint} onChange={event => {setCheckpoint(event.target.value);}}/><Button disabled={!/^r1:\d{16}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(checkpoint)} onClick={() => {setAsOf(checkpoint); setSelected(null); setFilter('tab', 'records');}}>Открыть</Button></Space.Compact></Card></>},
        ]}/>
        <Drawer title={node ? memoryNodeLabel(node) : 'Запись памяти'} open={selected !== null && tab !== 'graph'} onClose={() => {setSelected(null);}} size={780}>
            <DataState loading={!asOf && detail.isPending} error={detail.error} empty={!node}>{node && <><Space wrap style={{marginBottom: 20}}><Tag>{node.entity}</Tag><Tag>Версия {node.version}</Tag>{!asOf && <><Button icon={<EditOutlined aria-hidden="true"/>} disabled={immutable} onClick={() => {mutation.reset(); setReason('changed'); setEditing(node);}}>Исправить</Button>{pendingProposal && <Popconfirm title="Принять предложение от своего имени?" description="Исходный автор сохранится. В записи появится ваше решение." onConfirm={() => {mutation.mutate({operation: 'adopt', teamId, input: {entity: node.entity as 'OperatingRule' | 'Preference', id: node.id, expectedVersion: node.version}});}}><Button loading={mutation.isPending}>Принять предложение</Button></Popconfirm>}<Popconfirm title="Убрать запись из актуальной памяти?" description="Срок действия завершится. Записанная история и происхождение сохраняются." onConfirm={() => {mutation.mutate({operation: 'forget', teamId, input: {entity: node.entity, id: node.id, expectedVersion: node.version, mode: 'invalidate'}});}}><Button danger disabled={immutable} loading={mutation.isPending}>Забыть</Button></Popconfirm></>}</Space>
                {immutable && <Alert type="info" title="Идентификационные записи управляются сервисом пользователей и команд." style={{marginBottom: 16}}/>}
                <Descriptions column={1} size="small" items={[{key: 'id', label: 'ID', children: node.id}, {key: 'source', label: 'Источник', children: SOURCE_LABELS[node.system.sourceKind ?? ''] ?? node.system.sourceKind ?? '—'}, {key: 'human', label: 'Участник', children: node.system.administratorAction?.actorUserId ?? '—'}, {key: 'created', label: 'Создана', children: formatDate(node.createdAt)}, {key: 'updated', label: 'Обновлена', children: formatDate(node.updatedAt)}]}/>
                <Tabs items={[{key: 'data', label: 'Содержимое', children: <JsonView value={node.data}/>}, {key: 'relations', label: `Связи (${detail.data?.neighbors.length ?? 0})`, children: asOf ? <p>Соседние записи показываются для актуальной памяти.</p> : <MemoryGraph scopeKey={`${teamId}:${asOf}`} truncated={detail.data?.truncated} nodes={[node]} selected={node} neighbors={detail.data?.neighbors} onSelect={setSelected}/>}, {key: 'origin', label: 'Происхождение', children: <JsonView value={node.system}/>}]}/>
            </>}</DataState>
        </Drawer>
        <Modal title={editing ? `Исправить ${editing.entity}` : 'Добавить запись памяти'} open={editing !== null || creating} onCancel={() => {setEditing(null); setCreating(false);}} footer={null} width={760} destroyOnHidden>
            {editing ? <><p>Команда: <strong>{teamId}</strong> · версия {editing.version}. Если запись уже изменена, сохранение будет отклонено.</p><Select aria-label="Причина исправления" value={reason} onChange={setReason} style={{width: '100%', marginBottom: 16}} options={[{value: 'changed', label: 'Обстоятельства изменились'}, {value: 'wrong', label: 'Предыдущая запись была ошибочной'}]}/></> : <Select aria-label="Тип новой записи" value={createEntity} onChange={setCreateEntity} options={options.filter(item => item.value !== 'Person' && item.value !== 'Team')} style={{width: '100%', marginBottom: 16}}/>}
            {selectedSchema && <p className="muted">{selectedSchema.description}</p>}
            {formSchema && <SchemaForm key={editing ? `${editing.id}:${editing.version}` : createEntity} schema={formSchema} initialData={editing?.data} loading={mutation.isPending} submitLabel={editing ? 'Сохранить исправление' : 'Добавить запись'} onSubmit={data => {
                if (editing) mutation.mutate({operation: 'correct', teamId, input: {entity: editing.entity, id: editing.id, expectedVersion: editing.version, data, reason, relations: []}});
                else mutation.mutate({operation: 'remember', teamId, input: {candidates: [{ref: 'entry', entity: createEntity, data, relations: []}]}});
            }}/>}
            {mutation.error && <Alert type="error" title="Не удалось сохранить" description={mutation.error.message}/>}
        </Modal>
    </>;
}

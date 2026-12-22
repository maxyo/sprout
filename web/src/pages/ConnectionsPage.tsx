import {useState, type ReactNode} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {DeleteOutlined, LinkOutlined, PlusOutlined, ReloadOutlined} from '@ant-design/icons';
import type {Dayjs} from 'dayjs';
import {z} from 'zod';
import {usePanelSession} from '../App';
import {Alert, Button, Card, DatePicker, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tabs, Tag} from '../ui';
import {DataState, PageHeading, StatusTag, formatDate, formatDuration} from '../components/common';
import {
    panelListTeams, panelTeamConnectionProviders, panelListTeamConnections, panelUpdateTeamConnection,
    panelDeleteTeamConnection, panelTeamConnectionForm, panelPrepareTeamConnection, panelConnectTeamProvider,
    panelTeamConnectionHistory, panelTeamConnectionChanges,
} from '../api/generated/panel';
import {PanelConnectTeamProviderBody, PanelPrepareTeamConnectionBody, PanelUpdateTeamConnectionBody} from '../api/generated/models';

type Connection = Awaited<ReturnType<typeof panelListTeamConnections>>['items'][number];
type SetupForm = Awaited<ReturnType<typeof panelTeamConnectionForm>>;
type HistoryQuery = NonNullable<Parameters<typeof panelTeamConnectionHistory>[1]>;
const statusChoices = [{value: 'running', label: 'Выполняется'}, {value: 'success', label: 'Успешно'}, {value: 'failed', label: 'Ошибка'}, {value: 'unknown', label: 'Исход неизвестен'}];
const sourceChoices = [{value: 'mcp', label: 'Инструмент агента'}, {value: 'workflow', label: 'Шаг workflow'}, {value: 'storage', label: 'Git и хранилище'}, {value: 'service', label: 'Служебная операция'}];
const approvalLabels = {human: 'Решение участника', policy: 'Политика', inherited: 'Унаследовано', not_required: 'Не требуется', unavailable: 'Нет данных'};
const encode = encodeURIComponent;

export default function ConnectionsPage(): ReactNode {
    const session = usePanelSession(); const client = useQueryClient();
    const [search, setSearch] = useSearchParams();
    const teamId = session.user.role === 'admin' ? search.get('teamId') ?? session.user.teamId : session.user.teamId;
    const manage = session.user.role === 'admin' || session.user.role === 'owner';
    const teams = useQuery({queryKey: ['teams'], queryFn: () => panelListTeams()});
    const list = useQuery({queryKey: ['team-connections', teamId], queryFn: () => panelListTeamConnections(encode(teamId)), refetchInterval: 15_000});
    const [editing, setEditing] = useState<Connection | null>(null);
    const [setup, setSetup] = useState<{provider: string; existing?: Connection} | null>(null);
    const [choosing, setChoosing] = useState(false);
    const providers = useQuery({queryKey: ['team-connection-providers', teamId], queryFn: () => panelTeamConnectionProviders(encode(teamId)), enabled: choosing});
    const invalidate = async () => {await client.invalidateQueries({queryKey: ['team-connections', teamId]}); await client.invalidateQueries({queryKey: ['connection-changes', teamId]});};
    const update = useMutation({mutationFn: (row: Connection) => panelUpdateTeamConnection(encode(teamId), encode(row.connectionRef), {expectedUpdatedAt: row.updatedAt, state: row.state === 'enabled' ? 'disabled' : 'enabled'}), onSuccess: invalidate});
    const remove = useMutation({mutationFn: (row: Connection) => panelDeleteTeamConnection(encode(teamId), encode(row.connectionRef), {expectedUpdatedAt: row.updatedAt}), onSuccess: invalidate});
    const selectTeam = (value: string) => {setEditing(null); setSetup(null); const next = new URLSearchParams(); next.set('teamId', value); setSearch(next);};
    return <><PageHeading eyebrow="Рабочее пространство" title="Подключения" description="Доступ команды к сервисам и история фактических обращений." actions={<Space><Link to="/connections/personal">Личные подключения</Link>{manage && <Button type="primary" icon={<PlusOutlined aria-hidden/>} onClick={() => {setChoosing(true);}}>Подключить сервис</Button>}</Space>}/>
        <Card><Space wrap style={{marginBottom: 16}}><span>Команда</span><Select aria-label="Команда подключения" style={{minWidth: 220}} value={teamId} disabled={session.user.role !== 'admin'} onChange={selectTeam} options={teams.data?.items.map(team => ({value: team.teamId, label: team.name}))}/><Button icon={<ReloadOutlined aria-hidden/>} onClick={() => {void invalidate();}}>Обновить</Button></Space>
            {(remove.error || update.error) && <Alert type="error" title="Изменение не сохранено" description={(remove.error ?? update.error)?.message} showIcon/>}
            <Tabs key={teamId} items={[
                {key: 'connections', label: 'Подключения', children: <DataState loading={list.isPending} error={list.error}><Table rowKey="connectionRef" dataSource={list.data?.items ?? []} pagination={false} scroll={{x: 1000}} columns={[
                    {title: 'Подключение', render: (_, row) => <div><strong>{row.connectionAlias}</strong><div className="muted small">{row.provider}</div></div>},
                    {title: 'Статус', dataIndex: 'state', render: (state: string) => <StatusTag status={state}/>},
                    {title: 'Доступ к выполнению', render: (_, row) => <div>{(row.grants.allowedUserIds ?? []).length} участников<div className="muted small">{(row.grants.allowedWorkflowNames ?? []).length ? `${(row.grants.allowedWorkflowNames ?? []).length} workflow` : 'Все workflow с разрешённым подключением'}</div></div>},
                    {title: 'Изменено', dataIndex: 'updatedAt', render: (value: string) => formatDate(value)},
                    {title: '', render: (_, row) => <Space wrap>{manage && <><Button onClick={() => {setEditing(row);}}>Настроить</Button><Button onClick={() => {setSetup({provider: row.provider, existing: row});}}>Ротация</Button><Button loading={update.isPending && update.variables.connectionRef === row.connectionRef} onClick={() => {update.mutate(row);}}>{row.state === 'enabled' ? 'Отключить' : 'Включить'}</Button><Popconfirm title="Удалить подключение?" description="Доступ прекратится. История обращений сохранится на 365 дней." okText="Удалить" cancelText="Отмена" onConfirm={() => {remove.mutate(row);}}><Button danger icon={<DeleteOutlined aria-hidden/>} aria-label={`Удалить ${row.connectionAlias}`}/></Popconfirm></>}<Button onClick={() => {const next = new URLSearchParams(search); next.set('connectionRef', row.connectionRef); next.set('view', 'history'); setSearch(next);}}>История</Button></Space>},
                ]}/></DataState>},
                {key: 'history', label: 'История обращений', children: <ConnectionHistory teamId={teamId} connections={list.data?.items ?? []}/>},
                {key: 'changes', label: 'Изменения настроек', children: <ConfigurationChanges teamId={teamId}/>},
            ]} activeKey={search.get('view') ?? 'connections'} onChange={view => {const next = new URLSearchParams(search); next.set('view', view); setSearch(next);}}/>
        </Card>
        <Modal open={choosing} onCancel={() => {setChoosing(false);}} footer={null} title="Подключить сервис"><DataState loading={providers.isPending} error={providers.error}><Space orientation="vertical" style={{width: '100%'}}>{providers.data?.items.map(provider => <Button key={provider.provider} block icon={<LinkOutlined aria-hidden/>} onClick={() => {setChoosing(false); setSetup({provider: provider.provider});}}>{provider.label}</Button>)}</Space></DataState></Modal>
        {editing && <ConnectionEditor key={editing.connectionRef} teamId={teamId} connection={editing} onClose={() => {setEditing(null);}}/>}
        {setup && <TeamConnectionSetup key={`${teamId}:${setup.provider}:${setup.existing?.connectionRef ?? 'new'}`} teamId={teamId} {...setup} onClose={() => {setSetup(null);}}/>}
    </>;
}

function ConnectionEditor({teamId, connection, onClose}: {teamId: string; connection: Connection; onClose: () => void}): ReactNode {
    const client = useQueryClient();
    const mutation = useMutation({gcTime: 0, mutationFn: (values: Record<string, unknown>) => panelUpdateTeamConnection(encode(teamId), encode(connection.connectionRef), PanelUpdateTeamConnectionBody.parse({expectedUpdatedAt: connection.updatedAt,
        connectionAlias: values.connectionAlias, grants: {allowedUserIds: splitList(values.users), allowedWorkflowNames: splitList(values.workflows)}, capabilities: splitList(values.capabilities),
        ...(typeof values.config === 'string' && values.config.trim() ? {config: z.record(z.string(), z.unknown()).parse(JSON.parse(values.config) as unknown)} : {}),
    })), onSuccess: async () => {await client.invalidateQueries({queryKey: ['team-connections', teamId]}); await client.invalidateQueries({queryKey: ['connection-changes', teamId]}); onClose();}});
    return <Modal open title={`Настроить ${connection.connectionAlias}`} onCancel={onClose} footer={null} destroyOnHidden><Form layout="vertical" initialValues={{connectionAlias: connection.connectionAlias, users: (connection.grants.allowedUserIds ?? []).join('\n'), workflows: (connection.grants.allowedWorkflowNames ?? []).join('\n'), capabilities: connection.capabilities.join('\n')}} onFinish={(values: Record<string, unknown>) => {mutation.mutate(values);}}>
        <Form.Item name="connectionAlias" label="Название" rules={[{required: true}]}><Input maxLength={128}/></Form.Item>
        <Form.Item name="users" label="ID участников с доступом к выполнению" extra="Один ID на строку. Пустой список никому не разрешает использование."><Input.TextArea rows={3}/></Form.Item>
        <Form.Item name="workflows" label="Разрешённые workflow" extra="Один ID на строку. Пустой список не ограничивает workflow."><Input.TextArea rows={3}/></Form.Item>
        <Form.Item name="capabilities" label="Capabilities" extra="Один идентификатор на строку."><Input.TextArea rows={2}/></Form.Item>
        <Form.Item name="config" label="Полная новая конфигурация провайдера (JSON)" extra="Необязательно. Сохранённые секреты не отображаются. При замене заполните все обязательные поля."><Input.TextArea rows={4} autoComplete="off"/></Form.Item>
        {mutation.error && <Alert type="error" title="Не удалось сохранить" description={mutation.error.message} showIcon/>}
        <Space><Button type="primary" htmlType="submit" loading={mutation.isPending}>Сохранить</Button><Button onClick={onClose}>Отмена</Button></Space>
    </Form></Modal>;
}

function TeamConnectionSetup({teamId, provider, existing, onClose}: {teamId: string; provider: string; existing?: Connection; onClose: () => void}): ReactNode {
    const [form] = Form.useForm<Record<string, unknown>>(); const client = useQueryClient(); const [idempotencyKey] = useState(() => crypto.randomUUID());
    const setup = useQuery({queryKey: ['team-connection-form', teamId, provider], queryFn: () => panelTeamConnectionForm(encode(teamId), encode(provider)), gcTime: 0, staleTime: 0});
    const [prepared, setPrepared] = useState<SetupForm | null>(null); const [oauth, setOauth] = useState<string | null>(null);
    const [users, setUsers] = useState(existing?.grants.allowedUserIds?.join('\n') ?? '');
    const [workflows, setWorkflows] = useState(existing?.grants.allowedWorkflowNames?.join('\n') ?? '');
    const current = prepared ?? setup.data;
    const mutation = useMutation({gcTime: 0, mutationFn: async () => {
        if (!current) throw new Error('Форма подключения не загружена.');
        const values = await form.validateFields();
        try {
            const body = PanelPrepareTeamConnectionBody.parse({values, ...(current.preparationId ? {preparationId: current.preparationId} : {})});
            if (current.stage === 'bootstrap') return {kind: 'prepared' as const, form: await panelPrepareTeamConnection(encode(teamId), encode(provider), body)};
            return await panelConnectTeamProvider(encode(teamId), encode(provider), PanelConnectTeamProviderBody.parse({...body,
                grants: {allowedUserIds: splitList(users), allowedWorkflowNames: splitList(workflows)}, capabilities: existing?.capabilities ?? [], idempotencyKey,
                ...(existing ? {connectionRef: existing.connectionRef, expectedUpdatedAt: existing.updatedAt} : {}),
            }));
        } finally {for (const field of current.fields) if (field.secret) form.setFieldValue(field.path, undefined);}
    }, onSuccess: async result => {
        if (result.kind === 'prepared') {form.resetFields(); setPrepared(result.form); return;}
        if (result.kind === 'oauth') {setOauth(result.authUrl); return;}
        form.resetFields(); await client.invalidateQueries({queryKey: ['team-connections', teamId]}); onClose();
    }});
    const close = () => {form.resetFields(); mutation.reset(); onClose();};
    return <Modal open title={`${existing ? 'Ротация' : 'Подключение'}: ${current?.label ?? provider}`} onCancel={close} footer={null} width={640} destroyOnHidden>
        <DataState loading={setup.isPending} error={setup.error}>{oauth ? <Space orientation="vertical"><Alert type="info" title="Завершите вход у провайдера" description="Доступ к выбранной команде повторно проверяется при завершении."/><Button type="primary" href={oauth} target="_blank" rel="noopener noreferrer">Продолжить подключение</Button><Button onClick={() => {void client.invalidateQueries({queryKey: ['team-connections', teamId]}); close();}}>Я завершил вход</Button></Space> : current && <Form key={current.preparationId ?? current.stage} form={form} layout="vertical" initialValues={{...Object.fromEntries(current.fields.filter(field => !field.secret).map(field => [field.path, field.defaultValue])), ...(existing ? {'connection.alias': existing.connectionAlias} : {})}} onFinish={() => {mutation.mutate();}}>
            {current.instructions && <p className="muted">{current.instructions}</p>}
            {current.fields.map(field => <Form.Item key={field.path} name={field.path} label={field.label} extra={field.description} valuePropName={field.type === 'boolean' ? 'checked' : 'value'} rules={[{required: field.required, message: `Заполните поле «${field.label}»`}]}>
                {field.secret ? <Input.Password autoComplete="new-password"/> : field.type === 'boolean' ? <Switch/> : field.type === 'number' ? <InputNumber style={{width: '100%'}}/> : field.type === 'enum' ? <Select options={field.options.map(value => ({value, label: value}))}/> : field.type === 'stringArray' ? <Select mode="tags" options={field.options.map(value => ({value, label: value}))}/> : <Input autoComplete="off"/>}
            </Form.Item>)}
            {current.stage !== 'bootstrap' && <><Form.Item label="ID участников с доступом" extra="Один ID на строку; управление подключением само по себе не даёт доступа к выполнению."><Input.TextArea value={users} onChange={event => {setUsers(event.target.value);}} rows={3}/></Form.Item><Form.Item label="Разрешённые workflow" extra="Пустой список не ограничивает workflow."><Input.TextArea value={workflows} onChange={event => {setWorkflows(event.target.value);}} rows={2}/></Form.Item></>}
            {mutation.error && <Alert type="error" showIcon title="Подключение не завершено" description={mutation.error.message}/>}
            <Space><Button type="primary" htmlType="submit" loading={mutation.isPending}>{current.stage === 'bootstrap' ? 'Продолжить' : existing ? 'Обновить подключение' : 'Подключить'}</Button><Button onClick={close}>Отмена</Button></Space>
        </Form>}</DataState>
    </Modal>;
}

function ConnectionHistory({teamId, connections}: {teamId: string; connections: Connection[]}): ReactNode {
    const [search, setSearch] = useSearchParams(); const [page, setPage] = useState(1); const [range, setRange] = useState<readonly [Dayjs | null, Dayjs | null] | null>(null);
    const [status, setStatus] = useState<HistoryQuery['status']>(); const [source, setSource] = useState<HistoryQuery['source']>();
    const [provider, setProvider] = useState(''); const [actor, setActor] = useState('');
    const connectionRef = search.get('connectionRef') ?? undefined;
    const query: HistoryQuery = {connectionRef, status, source, provider: provider || undefined, actorUserId: actor || undefined, from: range?.[0]?.toISOString(), to: range?.[1]?.toISOString(), limit: 30, offset: (page - 1) * 30};
    const list = useQuery({queryKey: ['connection-history', teamId, query], queryFn: () => panelTeamConnectionHistory(encode(teamId), query), refetchInterval: 5000});
    const chooseConnection = (value: string | undefined) => {const next = new URLSearchParams(search); if (value) next.set('connectionRef', value); else next.delete('connectionRef'); setPage(1); setSearch(next);};
    return <><p className="muted">365 дней. История отражает начало и исход фактической операции. Неизвестный исход после прерывания не означает успешное выполнение.</p><Space wrap style={{marginBottom: 16}}>
        <Select allowClear showSearch aria-label="Подключение истории" placeholder="Все подключения" value={connectionRef} onChange={chooseConnection} style={{width: 230}} options={[...connections.map(connection => ({value: connection.connectionRef, label: connection.connectionAlias})), ...(connectionRef && !connections.some(connection => connection.connectionRef === connectionRef) ? [{value: connectionRef, label: 'Удалённое подключение'}] : [])]}/>
        <Select allowClear aria-label="Статус обращения" placeholder="Все исходы" value={status} onChange={value => {setPage(1); setStatus(value);}} options={statusChoices} style={{width: 190}}/>
        <Select allowClear aria-label="Источник обращения" placeholder="Все источники" value={source} onChange={value => {setPage(1); setSource(value);}} options={sourceChoices} style={{width: 210}}/>
        <Input aria-label="Провайдер истории" placeholder="Провайдер" value={provider} onChange={event => {setPage(1); setProvider(event.target.value);}} style={{width: 140}}/>
        <Input aria-label="Инициатор истории" placeholder="ID инициатора" value={actor} onChange={event => {setPage(1); setActor(event.target.value);}} style={{width: 180}}/>
        <DatePicker.RangePicker showTime aria-label="Период обращений" onChange={value => {setPage(1); setRange(value);}}/>
    </Space><DataState loading={list.isPending} error={list.error}><Table rowKey="id" dataSource={list.data?.items ?? []} scroll={{x: 1450}} pagination={{current: page, pageSize: 30, total: list.data?.total, showSizeChanger: false, onChange: setPage}} columns={[
        {title: 'Операция', render: (_, row) => <div><strong>{row.operation}</strong><div className="muted small">{sourceChoices.find(source => source.value === row.source)?.label}</div>{row.connections.map(connection => <Tag key={connection.connectionRef}>{connection.provider}</Tag>)}</div>},
        {title: 'Начало / длительность', render: (_, row) => <div>{formatDate(row.startedAt)}<div className="muted small">{row.durationMs === null ? '—' : formatDuration(row.durationMs)}</div></div>},
        {title: 'Исход', render: (_, row) => <Tag color={row.status === 'success' ? 'green' : row.status === 'unknown' ? 'orange' : row.status === 'failed' ? 'red' : 'blue'}>{statusChoices.find(status => status.value === row.status)?.label}</Tag>},
        {title: 'Инициатор', render: (_, row) => <div>{row.actorUserId ?? 'Система'}<div className="muted small">{row.agentName ?? '—'}</div></div>},
        {title: 'Подтверждение', render: (_, row) => <div>{row.approvalGrantId ? <Link to={`/workflows/approvals?approvalId=${encode(row.approvalGrantId)}`}>{approvalLabels[row.approvalMode ?? 'unavailable']}</Link> : approvalLabels[row.approvalMode ?? 'unavailable']}<div className="muted small">{row.approverUserId ?? '—'}</div></div>},
        {title: 'Контекст', render: (_, row) => <Space orientation="vertical" size={2}>{row.workflowRunId && <Link to={`/workflows/runs/${encode(row.workflowRunId)}`}>{row.workflowName ?? 'Запуск'}{row.stepId ? ` / ${row.stepId}` : ''}</Link>}{row.conversationKey && <Link to={`/conversations/${encode(row.conversationKey)}`}>Диалог</Link>}{row.sessionId ? <Link to={`/sessions/${encode(row.sessionId)}`}>{row.agentRunId ? `Запуск агента ${row.agentRunId}` : 'Сессия'}</Link> : row.agentRunId && <span className="muted small">Запуск агента {row.agentRunId}</span>}{row.threadId && <span className="muted small">{row.channel}: {row.threadId}</span>}</Space>},
    ]}/></DataState></>;
}

function ConfigurationChanges({teamId}: {teamId: string}): ReactNode {
    const [page, setPage] = useState(1); const [search] = useSearchParams();
    const list = useQuery({queryKey: ['connection-changes', teamId, page, search.get('connectionRef')], queryFn: () => panelTeamConnectionChanges(encode(teamId), {connectionRef: search.get('connectionRef') ?? undefined, limit: 30, offset: (page - 1) * 30}), refetchInterval: 15_000});
    return <><p className="muted">Автор и изменённые поля. Значения секретов не сохраняются в этой истории.</p><DataState loading={list.isPending} error={list.error}><Table rowKey="id" dataSource={list.data?.items ?? []} pagination={{current: page, pageSize: 30, total: list.data?.total, onChange: setPage, showSizeChanger: false}} columns={[
        {title: 'Дата', dataIndex: 'createdAt', render: (value: string) => formatDate(value)}, {title: 'Автор', dataIndex: 'actorUserId'},
        {title: 'Провайдер', dataIndex: 'provider'}, {title: 'Действие', dataIndex: 'operation', render: (value: string) => ({created: 'Создано', updated: 'Изменено', deleted: 'Удалено'}[value] ?? value)},
        {title: 'Поля', render: (_, row) => row.changedFields.join(', ') || '—'},
    ]}/></DataState></>;
}

function splitList(value: unknown): string[] {return typeof value === 'string' ? [...new Set(value.split(/[\n,]/u).map(item => item.trim()).filter(Boolean))] : [];}

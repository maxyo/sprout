import {useState} from 'react';
import type {ReactNode} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {CheckOutlined, CloseOutlined, CopyOutlined, DeleteOutlined, LinkOutlined, PauseOutlined, PlayCircleOutlined, PlusOutlined, ReloadOutlined, SafetyCertificateOutlined, TeamOutlined} from '@ant-design/icons';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import {z} from 'zod';
import {
    panelListUsers, panelListTeams, panelListApprovals, panelResolveApproval, panelGetApproval,
    panelListSchedules, panelGetSchedule, panelCreateSchedule, panelSetScheduleStatus, panelDeleteSchedule,
    panelListWorkflows, panelListConnections, panelDisconnectConnection, panelListConnectionProviders,
    panelGetConnectionForm, panelPrepareConnection, panelConnectProvider,
    panelGetProfile, panelUpdateProfile, panelListBrowserSessions, panelRevokeBrowserSession,
    panelGetDiagnostics, getPanelAnalyticsBreakdown,
} from '../api/generated/panel';
import {PanelCreateScheduleBody, PanelPrepareConnectionBody, PanelUpdateProfileBody} from '../api/generated/models';
import {Alert, Avatar, Button, Card, Collapse, DatePicker, Descriptions, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tabs, Tag, Tooltip} from '../ui';
import {DataState, JsonView, MetricCard, PageHeading, StatusTag, TokenValue, formatDate, formatDuration, formatNumber} from '../components/common';
import {usePanelSession} from '../App';
import {PanelPasswordSettings} from '../components/PanelPasswordSettings';

dayjs.extend(utc);
dayjs.extend(timezone);
type Section = 'users' | 'approvals' | 'schedules' | 'connections' | 'settings';
type Approval = Awaited<ReturnType<typeof panelListApprovals>>['items'][number];
type Schedule = Awaited<ReturnType<typeof panelListSchedules>>['items'][number];
type ConnectionForm = Awaited<ReturnType<typeof panelGetConnectionForm>>;

export default function OperationsPage({section}: {section: Section}): ReactNode {
    switch (section) {
        case 'users': return <UsersPage/>;
        case 'approvals': return <ApprovalsPage/>;
        case 'schedules': return <SchedulesPage/>;
        case 'connections': return <ConnectionsPage/>;
        case 'settings': return <SettingsPage/>;
    }
}

function usePage() {
    const [search, setSearch] = useSearchParams();
    const raw = Number(search.get('page') ?? 1);
    const page = Number.isSafeInteger(raw) && raw > 0 ? raw : 1;
    return {page, search, setSearch, pagination: {current: page, pageSize: 30, showSizeChanger: false,
        onChange: (next: number) => {const params = new URLSearchParams(search); params.set('page', String(next)); setSearch(params);}}};
}

function UsersPage(): ReactNode {
    const {page, pagination} = usePage();
    const users = useQuery({queryKey: ['users', page], queryFn: () => panelListUsers({limit: 30, offset: (page - 1) * 30})});
    const teams = useQuery({queryKey: ['teams'], queryFn: () => panelListTeams()});
    const usage = useQuery({queryKey: ['user-directory-usage'], queryFn: () => getPanelAnalyticsBreakdown({dimension: 'user', limit: 200})});
    const byUser = new Map(usage.data?.items.map(item => [item.key, item.usage]));
    const teamNames = new Map(teams.data?.items.map(item => [item.teamId, item.name]));
    return <><PageHeading eyebrow="Рабочее пространство" title="Люди и команды" description="Кто запускает процессы, как устроены команды и куда уходит потребление."/>
        <div className="metric-grid"><MetricCard label="Пользователи" value={formatNumber(users.data?.total)} icon={<TeamOutlined aria-hidden/>}/><MetricCard label="Команды" value={formatNumber(teams.data?.items.length)} hint="Изолированные рабочие пространства"/><MetricCard label="Учёт использования" value="30 дней" hint="Инициатор и плательщик учитываются отдельно"/></div>
        <Card><Tabs items={[
            {key: 'users', label: 'Пользователи', children: <DataState loading={users.isPending} error={users.error}><Table rowKey="userId" dataSource={users.data?.items ?? []} pagination={{...pagination, total: users.data?.total}} scroll={{x: 750}} columns={[
                {title: 'Пользователь', render: (_, row) => <Space><Avatar size={32}>{(row.name ?? row.userId).slice(0, 1).toUpperCase()}</Avatar><Link to={`/users/${encodeURIComponent(row.userId)}`}>{row.name ?? row.userId}</Link></Space>},
                {title: 'Команда', dataIndex: 'teamId', render: (value: string) => teamNames.get(value) ?? value},
                {title: 'Роль', dataIndex: 'role', render: (role: string) => <Tag color={role === 'admin' ? 'green' : 'default'}>{role === 'admin' ? 'Администратор' : 'Участник'}</Tag>},
                {title: 'Токены · 30 дней', render: (_, row) => <TokenValue value={byUser.get(row.userId)?.totalTokens} href={`/users/${encodeURIComponent(row.userId)}`}/>},
                {title: 'Присоединился', dataIndex: 'createdAt', render: (value: string) => formatDate(value)},
            ]}/></DataState>},
            {key: 'teams', label: 'Команды', children: <DataState loading={teams.isPending} error={teams.error}><Table rowKey="teamId" dataSource={teams.data?.items ?? []} pagination={false} columns={[
                {title: 'Команда', dataIndex: 'name'}, {title: 'Идентификатор', dataIndex: 'teamId'},
                {title: 'Потребление', render: (_, row) => <Link to={`/analytics/tokens?teamId=${encodeURIComponent(row.teamId)}`}>Открыть аналитику →</Link>},
            ]}/></DataState>},
        ]}/></Card></>;
}

function ApprovalsPage(): ReactNode {
    const {page, pagination, search, setSearch} = usePage();
    const status = ['active','resumed','rejected','expired','cancelled'].find(value => value === search.get('status')) ?? 'active';
    const validatedStatus = z.enum(['active','resumed','rejected','expired','cancelled']).parse(status);
    const [selected, setSelected] = useState<Approval | null>(null);
    const requestedId = search.get('approvalId');
    const requested = useQuery({queryKey: ['approval', requestedId], queryFn: () => panelGetApproval(encodeURIComponent(requestedId ?? '')), enabled: Boolean(requestedId)});
    const visibleApproval = selected ?? requested.data;
    const closeApproval = (): void => {setSelected(null); const next = new URLSearchParams(search); next.delete('approvalId'); setSearch(next);};
    const approvals = useQuery({queryKey: ['approvals', status, page], queryFn: () => panelListApprovals({status: validatedStatus, limit: 30, offset: (page - 1) * 30}), refetchInterval: 5000});
    return <><PageHeading eyebrow="Workflow / Решения" title="Ожидают решения" description="Проверяйте действие и отвечайте в рамках своих полномочий."/>
        <Card><div className="section-head"><Select aria-label="Статус подтверждения" style={{width: 220}} value={status} onChange={value => {const next = new URLSearchParams(search); next.set('status', value); next.delete('page'); setSearch(next);}} options={[{value: 'active', label: 'Ожидают решения'}, {value: 'resumed', label: 'Подтверждены'}, {value: 'rejected', label: 'Отклонены'}, {value: 'expired', label: 'Истекли'}, {value: 'cancelled', label: 'Отменены'}]}/><span className="muted small">{approvals.data?.total ?? 0} запросов</span></div>
        <DataState loading={approvals.isPending} error={approvals.error}><Table rowKey="id" dataSource={approvals.data?.items ?? []} pagination={{...pagination, total: approvals.data?.total}} columns={[
            {title: 'Workflow', dataIndex: 'workflowName', render: (name: string | null, row) => row.workflowRunId ? <Link to={`/workflows/runs/${encodeURIComponent(row.workflowRunId)}`}>{name ?? 'Открыть запуск'}</Link> : name ?? '—'},
            {title: 'Уровень', dataIndex: 'level', render: (value: string | null) => <Tag color={value === 'critical' ? 'orange' : 'default'}>{value === 'critical' ? 'Критическое действие' : 'Подтверждение'}</Tag>},
            {title: 'Статус', dataIndex: 'status', render: (value: string) => <StatusTag status={value}/>},
            {title: 'До', dataIndex: 'expiresAt', render: (value: string | null) => formatDate(value)},
            {title: '', render: (_, row) => <Tooltip title={row.canResolve ? 'Открыть действие и принять решение' : 'Решение доступно назначенному участнику'}><Button type={row.canResolve ? 'primary' : 'default'} onClick={() => {setSelected(row);}}>{row.canResolve ? 'Рассмотреть' : 'Подробнее'}</Button></Tooltip>},
        ]}/></DataState></Card>{requested.error && <Alert type="error" title="Подтверждение недоступно" description={requested.error.message}/>} {visibleApproval && <ApprovalDialog approval={visibleApproval} onClose={closeApproval}/>}</>;
}

function ApprovalDialog({approval, onClose}: {approval: Approval; onClose: () => void}): ReactNode {
    const client = useQueryClient(); const [comment, setComment] = useState('');
    const [requestKey] = useState(() => crypto.randomUUID());
    const decision = useMutation({mutationFn: (value: 'approve' | 'reject' | 'comment' | 'cancel') => panelResolveApproval(encodeURIComponent(approval.id), {decision: value, ...(comment.trim() ? {comment: comment.trim()} : {}), idempotencyKey: requestKey}),
        onSuccess: async () => {await client.invalidateQueries({queryKey: ['approvals']}); onClose();}});
    return <Modal open title={approval.workflowName ?? 'Решение по действию'} onCancel={onClose} footer={null} width={720} destroyOnHidden>
        <Space orientation="vertical" style={{width: '100%'}} size={16}>
            <div className="coverage-note">Подтверждение действует для этого запроса. Сервер повторно проверяет назначенного участника и срок действия.</div>
            <JsonView value={safeJson(approval.displayJson)}/>
            {!approval.canResolve ? <Alert type="info" showIcon title="Решение недоступно" description="Запрос уже завершён либо предназначен другому участнику."/> : <>
                <Input.TextArea aria-label="Комментарий к решению" value={comment} onChange={event => {setComment(event.target.value);}} rows={3} maxLength={2000} placeholder="Комментарий к решению"/>
                <Space wrap><Button type="primary" icon={<CheckOutlined aria-hidden/>} loading={decision.isPending} onClick={() => {decision.mutate('approve');}}>Подтвердить</Button><Button danger icon={<CloseOutlined aria-hidden/>} disabled={decision.isPending} onClick={() => {decision.mutate('reject');}}>Отклонить</Button><Button disabled={decision.isPending || !comment.trim()} onClick={() => {decision.mutate('comment');}}>Отправить комментарий</Button><Button type="text" disabled={decision.isPending} onClick={() => {decision.mutate('cancel');}}>Отменить запрос</Button></Space>
            </>}
            {decision.error && <Alert type="error" showIcon title="Не удалось сохранить решение" description={decision.error.message}/>}
        </Space>
    </Modal>;
}

const scheduleKinds = [{value: 'cron', label: 'По календарю'}, {value: 'once', label: 'Один раз'}, {value: 'interval', label: 'Через интервал'}, {value: 'external_trigger', label: 'Внешнее событие'}, {value: 'workflow_event', label: 'Событие workflow'}];
function SchedulesPage(): ReactNode {
    const {page, pagination, search} = usePage(); const client = useQueryClient();
    const [creating, setCreating] = useState(false); const [copy, setCopy] = useState<Schedule | null>(null);
    const workflowName = search.get('workflowName') ?? undefined;
    const list = useQuery({queryKey: ['schedules', page, workflowName], queryFn: () => panelListSchedules({limit: 30, offset: (page - 1) * 30, ...(workflowName ? {workflowName} : {})}), refetchInterval: 15000});
    const update = useMutation({mutationFn: ({id, status}: {id: string; status: 'active' | 'paused'}) => panelSetScheduleStatus(encodeURIComponent(id), {status}), onSuccess: async () => {await client.invalidateQueries({queryKey: ['schedules']});}});
    const remove = useMutation({mutationFn: (id: string) => panelDeleteSchedule(encodeURIComponent(id)), onSuccess: async () => {await client.invalidateQueries({queryKey: ['schedules']});}});
    return <><PageHeading eyebrow="Workflow / Расписания" title="Автоматические запуски" description="Запускайте процессы по времени и по событиям компании." actions={<Button type="primary" icon={<PlusOutlined aria-hidden/>} onClick={() => {setCopy(null); setCreating(true);}}>Создать расписание</Button>}/>
        {(update.error || remove.error) && <Alert type="error" showIcon title="Действие не выполнено" description={(update.error ?? remove.error)?.message}/>}
        <Card><DataState loading={list.isPending} error={list.error}><Table rowKey="id" dataSource={list.data?.items ?? []} pagination={{...pagination, total: list.data?.total}} scroll={{x: 1050}} columns={[
            {title: 'Название', dataIndex: 'name', render: (value: string, row) => <div><strong>{value}</strong><div className="small muted">{row.workflowName}</div></div>},
            {title: 'Тип', dataIndex: 'scheduleKind', render: (value: string) => scheduleKinds.find(kind => kind.value === value)?.label ?? value},
            {title: 'Статус', dataIndex: 'status', render: (value: string) => <StatusTag status={value}/>},
            {title: 'Часовой пояс', dataIndex: 'timezone'}, {title: 'Следующий запуск', dataIndex: 'nextRunAt', render: (value: string | null) => formatDate(value)},
            {title: 'Ошибки', dataIndex: 'failureCount'},
            {title: '', render: (_, row) => <Space><Tooltip title={row.status === 'active' ? 'Приостановить' : 'Возобновить'}><Button aria-label={row.status === 'active' ? 'Приостановить расписание' : 'Возобновить расписание'} icon={row.status === 'active' ? <PauseOutlined aria-hidden/> : <PlayCircleOutlined aria-hidden/>} loading={update.isPending && update.variables.id === row.id} onClick={() => {update.mutate({id: row.id, status: row.status === 'active' ? 'paused' : 'active'});}}/></Tooltip><Tooltip title="Создать на основе"><Button aria-label="Создать на основе расписания" icon={<CopyOutlined aria-hidden/>} onClick={() => {setCopy(row); setCreating(true);}}/></Tooltip><Popconfirm title="Удалить расписание?" description="Будущие запуски по этому расписанию прекратятся." okText="Удалить" cancelText="Отмена" onConfirm={() => {remove.mutate(row.id);}}><Button danger aria-label="Удалить расписание" icon={<DeleteOutlined aria-hidden/>} loading={remove.isPending && remove.variables === row.id}/></Popconfirm></Space>},
        ]}/></DataState></Card>{creating && <ScheduleDialog initial={copy} workflowName={search.get('workflowName') ?? undefined} onClose={() => {setCreating(false);}}/>}</>;
}

function ScheduleDialog({initial, workflowName, onClose}: {initial: Schedule | null; workflowName?: string; onClose: () => void}): ReactNode {
    const [form] = Form.useForm<Record<string, unknown>>(); const client = useQueryClient(); const session = usePanelSession();
    const [kind, setKind] = useState(initial?.scheduleKind ?? 'cron'); const [error, setError] = useState<string | null>(null);
    const original = useQuery({queryKey: ['schedule', initial?.id], queryFn: () => panelGetSchedule(encodeURIComponent(initial?.id ?? '')), enabled: initial !== null});
    const definition = original.data?.definition;
    const trigger = definition?.scheduleKind === 'external_trigger' || definition?.scheduleKind === 'workflow_event' ? definition.trigger : undefined;
    const workflows = useQuery({queryKey: ['schedule-workflows'], queryFn: () => panelListWorkflows({limit: 200})});
    const mutation = useMutation({mutationFn: async (values: Record<string, unknown>) => {
        const body: Record<string, unknown> = {
            name: values.name, workflowName: values.workflowName, scope: values.scope,
            timezone: values.timezone, scheduleKind: kind, inputs: parseJsonEditor(values.inputs, {}),
        };
        if (kind === 'cron') body.cronExpression = values.cronExpression;
        if (kind === 'interval') {
            body.intervalSeconds = values.intervalSeconds;
            if (dayjs.isDayjs(values.startAt)) body.startAt = dayjs.tz(values.startAt.format('YYYY-MM-DD HH:mm:ss'), String(values.timezone)).toISOString();
        }
        if (kind === 'once') {
            if (!dayjs.isDayjs(values.runAt)) throw new Error('Выберите дату и время запуска.');
            body.runAt = dayjs.tz(values.runAt.format('YYYY-MM-DD HH:mm:ss'), String(values.timezone)).toISOString();
        }
        if (kind === 'external_trigger' || kind === 'workflow_event') {
            body.trigger = {provider: kind === 'workflow_event' ? 'workflow' : values.provider, type: values.eventType,
                ...parseObjectEditor(values.triggerDetails, {})};
        }
        return panelCreateSchedule(PanelCreateScheduleBody.parse(body));
    }, onSuccess: async () => {await client.invalidateQueries({queryKey: ['schedules']}); onClose();}, onError: value => {setError(value.message);}});
    return <Modal open title={initial ? 'Новое расписание на основе существующего' : 'Новое расписание'} width={760} onCancel={onClose} footer={null} destroyOnHidden>
        <DataState loading={initial !== null && original.isPending} error={original.error}>{original.data?.copyUnavailableReason ? <Alert type="info" showIcon title="Создание копии недоступно" description={original.data.copyUnavailableReason}/> : <Form form={form} layout="vertical" initialValues={{
            name: initial ? `${initial.name} — копия` : '', workflowName: definition?.workflowName ?? initial?.workflowName ?? workflowName,
            scope: definition?.scope ?? initial?.scope ?? 'personal', timezone: definition?.timezone ?? initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            cronExpression: definition?.scheduleKind === 'cron' ? definition.cronExpression : '0 9 * * 1-5',
            intervalSeconds: definition?.scheduleKind === 'interval' ? definition.intervalSeconds : 3600,
            runAt: definition?.scheduleKind === 'once' ? dayjs(definition.runAt).tz(definition.timezone) : undefined,
            startAt: definition?.scheduleKind === 'interval' && definition.startAt ? dayjs(definition.startAt).tz(definition.timezone) : undefined,
            inputs: JSON.stringify(definition?.inputs ?? {}, null, 2), provider: trigger?.provider,
            triggerDetails: JSON.stringify(trigger ? {filters: trigger.filters, inputMapping: trigger.inputMapping, retryPolicy: trigger.retryPolicy, dryRun: trigger.dryRun} : {}, null, 2),
            eventType: trigger?.type ?? 'workflow.run.completed',
        }} onFinish={values => {setError(null); mutation.mutate(values);}}>
            {initial && <Alert type="info" title="Проверьте параметры нового запуска" description="Входы, время и условия события перенесены из исходного расписания. Результат нового расписания придёт вам в личный диалог." style={{marginBottom: 16}}/>}
            <div className="chart-grid"><Form.Item name="name" label="Название" rules={[{required: true, message: 'Укажите название'}]}><Input maxLength={200}/></Form.Item><Form.Item name="workflowName" label="Workflow" rules={[{required: true, message: 'Выберите workflow'}]}><Select showSearch options={workflows.data?.items.map(item => ({value: item.name, label: item.name})) ?? []} loading={workflows.isPending}/></Form.Item></div>
            <Form.Item label="Когда запускать"><Select value={kind} options={scheduleKinds} onChange={setKind}/></Form.Item>
            <div className="chart-grid"><Form.Item name="scope" label="Область"><Select options={[{value: 'personal', label: 'Личное расписание'}, {value: 'team', label: 'Расписание команды'}]}/></Form.Item><Form.Item name="timezone" label="Часовой пояс" rules={[{required: true}]}><Input placeholder="Asia/Nicosia"/></Form.Item></div>
            {kind === 'cron' && <Form.Item name="cronExpression" label="Выражение cron" extra="Например, 0 9 * * 1-5 — каждый будний день в 09:00." rules={[{required: true}]}><Input className="mono"/></Form.Item>}
            {kind === 'once' && <Form.Item name="runAt" label="Дата и время в выбранном часовом поясе" rules={[{required: true}]}><DatePicker showTime style={{width: '100%'}}/></Form.Item>}
            {kind === 'interval' && <Form.Item name="intervalSeconds" label="Интервал, секунд" rules={[{required: true}]}><InputNumber min={1} max={31536000} style={{width: '100%'}}/></Form.Item>}
            {kind === 'interval' && <Form.Item name="startAt" label="Первый запуск в выбранном часовом поясе" extra="Оставьте пустым, чтобы начать через указанный интервал."><DatePicker showTime style={{width: '100%'}}/></Form.Item>}
            {(kind === 'external_trigger' || kind === 'workflow_event') && <>
                {kind === 'external_trigger' && <Form.Item name="provider" label="Источник события" rules={[{required: true}]}><Input placeholder="jira, gitlab…"/></Form.Item>}
                <Form.Item name="eventType" label="Событие" rules={[{required: true}]}>{kind === 'workflow_event' ? <Select options={['completed', 'failed', 'cancelled', 'recovery_required', 'waiting'].map(value => ({value: `workflow.run.${value}`, label: `Workflow · ${value}`}))}/> : <Input placeholder="Тип события провайдера"/>}</Form.Item>
                <Form.Item name="triggerDetails" label="Фильтры и преобразование события (JSON)" extra="Необязательные filters, inputMapping, retryPolicy и dryRun."><Input.TextArea rows={4} className="mono"/></Form.Item>
            </>}
            <Form.Item name="inputs" label="Входные данные workflow (JSON)"><Input.TextArea rows={5} className="mono"/></Form.Item>
            <div className="coverage-note">Запуски от имени {session.user.name ?? session.user.userId}, команда {session.user.teamId}.</div>
            {error && <Alert type="error" showIcon title="Проверьте расписание" description={error} style={{marginBottom: 12}}/>}
            <Space><Button type="primary" htmlType="submit" loading={mutation.isPending}>Создать расписание</Button><Button onClick={onClose}>Отмена</Button></Space>
        </Form>}</DataState>
    </Modal>;
}

function ConnectionsPage(): ReactNode {
    const client = useQueryClient(); const [provider, setProvider] = useState<string | null>(null); const [choosing, setChoosing] = useState(false);
    const list = useQuery({queryKey: ['connections'], queryFn: () => panelListConnections()});
    const providers = useQuery({queryKey: ['connection-providers'], queryFn: () => panelListConnectionProviders()});
    const disconnect = useMutation({mutationFn: ({ref, provider: value}: {ref: string; provider: string}) => panelDisconnectConnection({provider: value, connectionRef: ref}), onSuccess: async () => {await client.invalidateQueries({queryKey: ['connections']});}});
    return <><PageHeading eyebrow="Рабочее пространство" title="Подключения" description="Системы компании, доступные вашим агентам и workflow." actions={<Button type="primary" icon={<PlusOutlined aria-hidden/>} onClick={() => {setChoosing(true);}}>Подключить сервис</Button>}/>
        {disconnect.error && <Alert type="error" showIcon title="Не удалось отключить сервис" description={disconnect.error.message}/>}
        <DataState loading={list.isPending} error={list.error}><div className="workflow-catalog">{list.data?.items.map(item => <Card key={item.ref} className="connection-card"><div className="section-head"><div className="workflow-card-icon"><LinkOutlined aria-hidden/></div><Tag>{item.scope === 'team' ? 'Команда' : 'Личное'}</Tag></div><h2>{item.alias}</h2><p className="muted">{item.provider}</p><div className="section-head"><StatusTag status={item.state}/>{item.declared && <Tag>Из конфигурации</Tag>}</div><Space wrap><Button disabled={item.declared} onClick={() => {setProvider(item.provider);}}>Переподключить</Button>{item.canDisconnect && <Popconfirm title="Отключить подключение?" description="Новые запуски потеряют доступ к этому сервису." okText="Отключить" cancelText="Отмена" onConfirm={() => {disconnect.mutate({ref: item.ref, provider: item.provider});}}><Button danger loading={disconnect.isPending && disconnect.variables.ref === item.ref}>Отключить</Button></Popconfirm>}</Space></Card>)}</div>{!list.data?.items.length && <Card><div className="empty-page"><LinkOutlined style={{fontSize: 30, color: '#2f9e6e'}}/><h2>Подключите первый сервис</h2><p className="muted">Форма подключения учитывает требования выбранного провайдера.</p><Button type="primary" onClick={() => {setChoosing(true);}}>Выбрать сервис</Button></div></Card>}</DataState>
        <Modal open={choosing} onCancel={() => {setChoosing(false);}} footer={null} title="Подключить сервис"><DataState loading={providers.isPending} error={providers.error}><Space orientation="vertical" style={{width: '100%'}}>{providers.data?.items.map(item => <Button key={item.provider} block size="large" icon={<LinkOutlined aria-hidden/>} onClick={() => {setChoosing(false); setProvider(item.provider);}}>{item.label}</Button>)}</Space></DataState></Modal>
        {provider && <ConnectionDialog provider={provider} onClose={() => {setProvider(null);}}/>}</>;
}

function ConnectionDialog({provider, onClose}: {provider: string; onClose: () => void}): ReactNode {
    const [form] = Form.useForm<Record<string, unknown>>(); const client = useQueryClient();
    const setup = useQuery({queryKey: ['connection-form', provider], queryFn: () => panelGetConnectionForm(encodeURIComponent(provider)), gcTime: 0, staleTime: 0});
    const [prepared, setPrepared] = useState<ConnectionForm | null>(null); const [error, setError] = useState<string | null>(null);
    const [oauth, setOauth] = useState<string | null>(null); const [connected, setConnected] = useState(false);
    const current = prepared ?? setup.data;
    const mutation = useMutation({gcTime: 0, mutationFn: async () => {
        if (!current) throw new Error('Форма подключения не загружена.');
        const values = await form.validateFields();
        const body = PanelPrepareConnectionBody.parse({values, ...(current.preparationId ? {preparationId: current.preparationId} : {})});
        try {
            if (current.stage === 'bootstrap') return {kind: 'prepared' as const, form: await panelPrepareConnection(encodeURIComponent(provider), body)};
            return await panelConnectProvider(encodeURIComponent(provider), body);
        } finally {
            for (const field of current.fields) if (field.secret) form.setFieldValue(field.path, undefined);
        }
    }, onSuccess: async result => {
        setError(null);
        if (result.kind === 'prepared') {form.resetFields(); setPrepared(result.form); return;}
        if (result.kind === 'oauth') {setOauth(result.authUrl); return;}
        form.resetFields(); setConnected(true); await client.invalidateQueries({queryKey: ['connections']});
    }, onError: value => {setError(value.message);}});
    const close = (): void => {form.resetFields(); mutation.reset(); onClose();};
    return <Modal open title={current?.label ?? provider} onCancel={close} footer={null} width={640} destroyOnHidden>
        <DataState loading={setup.isPending} error={setup.error}>{connected ? <div className="empty-page"><CheckOutlined style={{fontSize: 38, color: '#2f9e6e'}}/><h2>Подключение готово</h2><Button type="primary" onClick={close}>Готово</Button></div> : oauth ? <Space orientation="vertical"><Alert type="info" showIcon title="Завершите вход у провайдера" description="После подтверждения доступа вернитесь в Sprout."/><Button type="primary" href={oauth} target="_blank" rel="noopener noreferrer">Продолжить подключение</Button><Button icon={<ReloadOutlined aria-hidden/>} onClick={() => {void client.invalidateQueries({queryKey: ['connections']}); close();}}>Я завершил подключение</Button></Space> : current && <Form key={`${provider}:${current.preparationId ?? current.stage}`} form={form} layout="vertical" onFinish={() => {setError(null); mutation.mutate();}} initialValues={Object.fromEntries(current.fields.filter(field => !field.secret).map(field => [field.path, field.defaultValue]))}>
            {current.instructions && <p className="muted">{current.instructions}</p>}
            {current.fields.map(field => <Form.Item key={field.path} name={field.path} label={field.label} extra={field.description} valuePropName={field.type === 'boolean' ? 'checked' : 'value'} rules={[{required: field.required, message: `Заполните поле «${field.label}»`}]}>
                {field.secret ? <Input.Password autoComplete="new-password"/> : field.type === 'boolean' ? <Switch/> : field.type === 'number' ? <InputNumber style={{width: '100%'}}/> : field.type === 'enum' ? <Select options={field.options.map(value => ({value, label: value}))}/> : field.type === 'stringArray' ? <Select mode="tags" options={field.options.map(value => ({value, label: value}))}/> : <Input autoComplete="off"/>}
            </Form.Item>)}
            {error && <Alert type="error" showIcon title="Подключение не завершено" description={error} style={{marginBottom: 16}}/>}
            <Space><Button type="primary" htmlType="submit" loading={mutation.isPending}>{current.stage === 'bootstrap' ? 'Продолжить' : 'Подключить'}</Button><Button onClick={close}>Отмена</Button></Space>
        </Form>}</DataState>
    </Modal>;
}

function SettingsPage(): ReactNode {
    const profile = useQuery({queryKey: ['profile'], queryFn: () => panelGetProfile()});
    return <><PageHeading eyebrow="Рабочее пространство" title="Настройки" description="Ваш профиль, доступ к панели и состояние Sprout."/><Tabs items={[
        {key: 'profile', label: 'Мой профиль', children: <DataState loading={profile.isPending} error={profile.error}>{profile.data && <ProfileForm profile={profile.data}/>}</DataState>},
        {key: 'password', label: 'Пароль и вход', children: <PanelPasswordSettings/>},
        {key: 'sessions', label: 'Входы в панель', children: <BrowserSessions/>},
        {key: 'installation', label: 'Состояние установки', children: <Installation/>},
    ]}/></>;
}
function ProfileForm({profile}: {profile: Awaited<ReturnType<typeof panelGetProfile>>}): ReactNode {
    const client = useQueryClient(); const [saved, setSaved] = useState(false);
    const save = useMutation({mutationFn: (values: Record<string, unknown>) => panelUpdateProfile(PanelUpdateProfileBody.parse({...values, timezone: values.timezone || null, customPrompt: values.customPrompt || null})), onSuccess: async () => {setSaved(true); await client.invalidateQueries({queryKey: ['profile']});}});
    return <Card style={{maxWidth: 820}}><Descriptions column={2} items={[{key: 'name', label: 'Пользователь', children: profile.name ?? profile.userId}, {key: 'team', label: 'Команда', children: profile.teamId}]}/><Form layout="vertical" initialValues={profile} onValuesChange={() => {setSaved(false);}} onFinish={(values: Record<string, unknown>) => {save.mutate(values);}}>
        <Form.Item name="timezone" label="Часовой пояс"><Input placeholder="Asia/Nicosia"/></Form.Item>
        <Form.Item name="customPrompt" label="Личные инструкции для агентов" extra="Предпочтения учитываются в поддерживающих их сценариях."><Input.TextArea rows={5} maxLength={10000}/></Form.Item>
        <Form.Item name="useTeamLlmQuota" valuePropName="checked" label="Использовать доступную квоту команды"><Switch/></Form.Item>
        <Form.Item name="shareLlmApiKey" valuePropName="checked" label="Разрешить команде использовать мои API-ключи (запросы оплачиваю я)"><Switch/></Form.Item>
        {save.error && <Alert type="error" showIcon title="Не удалось сохранить профиль" description={save.error.message} style={{marginBottom: 12}}/>}
        <Space><Button type="primary" htmlType="submit" loading={save.isPending}>Сохранить настройки</Button>{saved && <span style={{color: '#2f9e6e'}}><CheckOutlined aria-hidden/> Сохранено</span>}</Space>
    </Form></Card>;
}
function BrowserSessions(): ReactNode {
    const client = useQueryClient(); const list = useQuery({queryKey: ['browser-sessions'], queryFn: () => panelListBrowserSessions()});
    const revoke = useMutation({mutationFn: (id: string) => panelRevokeBrowserSession(id), onSuccess: async () => {await client.invalidateQueries({queryKey: ['browser-sessions']});}});
    return <Card><div className="coverage-note"><SafetyCertificateOutlined aria-hidden/> Это входы в веб-панель. Сессии агентов находятся в отдельном разделе.</div>
        {revoke.error && <Alert type="error" title={revoke.error.message}/>}
        <DataState loading={list.isPending} error={list.error}><Table rowKey="id" dataSource={list.data?.items ?? []} pagination={false} columns={[
            {title: 'Вход', render: (_, row) => row.current ? <Tag color="green">Этот браузер</Tag> : <span className="mono">{row.id.slice(0, 8)}</span>},
            {title: 'Создан', dataIndex: 'createdAt', render: (value: string) => formatDate(value)},
            {title: 'Действует до', dataIndex: 'expiresAt', render: (value: string) => formatDate(value)},
            {title: '', render: (_, row) => <Popconfirm title={row.current ? 'Завершить текущий вход?' : 'Отозвать этот вход?'} okText="Завершить" cancelText="Отмена" onConfirm={() => {revoke.mutate(row.id);}}><Button danger loading={revoke.isPending && revoke.variables === row.id}>Завершить вход</Button></Popconfirm>},
        ]}/></DataState></Card>;
}
function Installation(): ReactNode {
    const diagnostics = useQuery({queryKey: ['diagnostics'], queryFn: () => panelGetDiagnostics(), refetchInterval: 30000});
    return <DataState loading={diagnostics.isPending} error={diagnostics.error}>{diagnostics.data && <><div className="metric-grid"><MetricCard label="Готовность" value={diagnostics.data.readiness.status} icon={<SafetyCertificateOutlined aria-hidden/>}/><MetricCard label="Версия" value={diagnostics.data.application.version}/><MetricCard label="Время работы" value={formatDuration(diagnostics.data.application.uptimeSeconds * 1000)}/></div><Card title="Установка"><Descriptions column={2} items={[{key: 'revision', label: 'Ревизия', children: diagnostics.data.application.revision ?? '—'}, {key: 'build', label: 'Сборка', children: formatDate(diagnostics.data.application.buildTime)}]}/><Collapse items={[{key: 'ready', label: 'Проверки готовности', children: <JsonView value={diagnostics.data.readiness}/>}, {key: 'startup', label: 'Проверки запуска', children: <JsonView value={diagnostics.data.startup}/>}]} /></Card></>}</DataState>;
}
function safeJson(text: string): unknown {try {return JSON.parse(text) as unknown;} catch {return text;}}
function parseJsonEditor(value: unknown, fallback: unknown): unknown {
    if (typeof value !== 'string' || !value.trim()) return fallback;
    try {return z.json().parse(JSON.parse(value) as unknown);} catch {throw new Error('Проверьте синтаксис JSON.');}
}
function parseObjectEditor(value: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
    return z.record(z.string(), z.unknown()).parse(parseJsonEditor(value, fallback));
}

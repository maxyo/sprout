import {WorkflowDailyActivity, MemoryDailyActivity} from '../components/DailyActivity';
import {useState} from 'react';
import type {ReactNode} from 'react';
import {Link, useParams, useSearchParams} from 'react-router-dom';
import {useQuery} from '@tanstack/react-query';
import {Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis} from 'recharts';
import {DollarOutlined, ThunderboltOutlined, PlayCircleOutlined, ClockCircleOutlined, FilterOutlined} from '@ant-design/icons';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezonePlugin from 'dayjs/plugin/timezone';
import {getPanelAnalyticsBreakdown, getPanelAnalyticsSummary, getPanelAnalyticsTimeseries, getPanelAnalyticsErrors, listPanelUsage, panelListRuns} from '../api/generated/panel';
import {GetPanelAnalyticsSummaryParams} from '../api/generated/models';
import {Alert, Button, Card, Collapse, DatePicker, Form, Input, Progress, Select, Space, Table, Tabs, Tag} from '../ui';
import {CsvButton, DataState, JsonView, MetricCard, PageHeading, StatusTag, TokenValue, formatDate, formatDuration, formatMoney, formatNumber} from '../components/common';

dayjs.extend(utc);
dayjs.extend(timezonePlugin);
const DAY_MS = 86400000;
const filterFields = [
    ['userId', 'Инициатор'], ['teamId', 'Команда'], ['payerId', 'Плательщик'],
    ['workflowName', 'Workflow'], ['workflowRunId', 'Запуск workflow'], ['definitionDigest', 'Версия workflow · digest'],
    ['stepId', 'Шаг'], ['agent', 'Агент'], ['provider', 'Провайдер'], ['model', 'Модель'],
    ['sessionId', 'Сессия агента'], ['conversationId', 'Тред · conversation ID'],
] as const;
const kinds = [{value: 'workflow', label: 'Workflow'}, {value: 'agent', label: 'Агенты'}, {value: 'formation', label: 'Формирование памяти'}, {value: 'embedding', label: 'Эмбеддинги'}];
const dimensions = [
    {value: 'workflow', label: 'По workflow'}, {value: 'executingWorkflow', label: 'По исполняемым workflow'}, {value: 'step', label: 'По шагам'},
    {value: 'user', label: 'По пользователям'}, {value: 'team', label: 'По командам'}, {value: 'payer', label: 'По плательщикам'},
    {value: 'agent', label: 'По агентам'}, {value: 'model', label: 'По моделям'}, {value: 'provider', label: 'По провайдерам'},
    {value: 'kind', label: 'По типу работы'}, {value: 'session', label: 'По сессиям'}, {value: 'thread', label: 'По тредам'}, {value: 'status', label: 'По статусу учёта'},
] as const;
type Dimension = typeof dimensions[number]['value'];
type Usage = Awaited<ReturnType<typeof getPanelAnalyticsSummary>>['usage'];

export function useAnalyticsPeriod() {
    const [search, setSearch] = useSearchParams();
    const days = ['1', '7', '30', '90', '365'].includes(search.get('days') ?? '') ? search.get('days') ?? '30' : '30';
    const timezone = search.get('timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    let error: string | undefined;
    try {new Intl.DateTimeFormat('en', {timeZone: timezone}).format();} catch {error = 'Укажите существующий часовой пояс, например Asia/Nicosia.';}
    const now = dayjs().tz(error ? 'UTC' : timezone);
    const end = now.endOf('day').valueOf() + 1;
    const start = Math.max(now.subtract(Number(days) - 1, 'day').startOf('day').valueOf(), end - 365 * DAY_MS);
    const custom = search.has('from') || search.has('to');
    const from = custom ? search.get('from') ?? '' : new Date(start).toISOString();
    const to = custom ? search.get('to') ?? '' : new Date(end).toISOString();
    const duration = Date.parse(to) - Date.parse(from);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 365 * DAY_MS) error = 'Выберите интервал от начала до конца длительностью не более 365 дней.';
    return {from, to, days: custom ? 'custom' : days, timezone, error,
        setDays: (value: string) => {const next = new URLSearchParams(search); next.set('days', value); next.delete('from'); next.delete('to'); resetPages(next); setSearch(next);}};
}

export function UsageMetrics({usage}: {usage: Usage}): ReactNode {
    return <div className="metric-grid">
        <MetricCard label="Токены" value={formatNumber(usage.totalTokens)} hint={`${formatNumber(usage.inputTokens)} вход · ${formatNumber(usage.outputTokens)} выход`} icon={<ThunderboltOutlined/>}/>
        <MetricCard label="Оценочная стоимость" value={usage.estimatedCostUsd === null ? 'Неизвестна' : formatMoney(usage.estimatedCostUsd)} hint={usage.unpricedRecords ? `${usage.estimatedCostUsd === null ? '' : 'Учтена часть расходов · '}${String(usage.unpricedRecords)} записей без цены` : 'Эквивалент API, USD'} icon={<DollarOutlined/>}/>
        <MetricCard label="Вызовы и запуски" value={formatNumber(usage.calls)} hint={usage.unknownRecords ? `${String(usage.unknownRecords)} с неполным учётом` : 'CLI учитывается на уровне запуска'} icon={<PlayCircleOutlined/>}/>
        <MetricCard label="Входные из кеша" value={formatNumber(usage.cachedInputTokens)} hint="Входят в общее число токенов" icon={<ClockCircleOutlined/>}/>
    </div>;
}

export default function AnalyticsPage({overview = false, user = false}: {overview?: boolean; user?: boolean}): ReactNode {
    const {section, id} = useParams();
    const [search, setSearch] = useSearchParams();
    const period = useAnalyticsPeriod();
    const dimension = dimensions.find(item => item.value === search.get('dimension'))?.value ?? (section === 'agents' ? 'agent' : section === 'memory' ? 'kind' : 'workflow');
    const rawFilters = Object.fromEntries(filterFields.flatMap(([key]) => search.get(key)?.trim() ? [[key, search.get(key)?.trim()]] : []));
    const defaultKind = section === 'memory' ? 'formation' : undefined;
    const parsed = GetPanelAnalyticsSummaryParams.safeParse({...rawFilters, from: period.from, to: period.to,
        ...(user && id ? {userId: id} : {}), ...(search.get('kind') || defaultKind ? {kind: search.get('kind') || defaultKind} : {})});
    const filters: GetPanelAnalyticsSummaryParams = parsed.success ? parsed.data : {};
    const error = period.error ?? (parsed.success ? undefined : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(' '));
    const enabled = error === undefined;
    const breakdownPage = pageNumber(search.get('breakdownPage'));
    const usagePage = pageNumber(search.get('usagePage'));
    const bucket = ['hour', 'day', 'week'].find(value => value === search.get('bucket')) ?? (period.days === '1' ? 'hour' : 'day');
    const bucketValue = bucket === 'hour' ? 'hour' : bucket === 'week' ? 'week' : 'day';
    const summary = useQuery({queryKey: ['analytics-summary', filters], queryFn: () => getPanelAnalyticsSummary(filters), enabled, refetchInterval: 30000});
    const series = useQuery({queryKey: ['analytics-series', filters, period.timezone, bucketValue], queryFn: () => getPanelAnalyticsTimeseries({...filters, bucket: bucketValue, timezone: period.timezone}), enabled});
    const breakdown = useQuery({queryKey: ['analytics-breakdown', filters, dimension, breakdownPage], queryFn: () => getPanelAnalyticsBreakdown({...filters, dimension, limit: 30, offset: (breakdownPage - 1) * 30}), enabled});
    const usage = useQuery({queryKey: ['analytics-usage', filters, usagePage], queryFn: () => listPanelUsage({...filters, limit: 30, offset: (usagePage - 1) * 30}), enabled});
    const failures = useQuery({queryKey: ['analytics-errors', filters], queryFn: () => getPanelAnalyticsErrors({...filters, limit: 200}), enabled: enabled && section === 'execution'});
    const runs = useQuery({queryKey: ['recent-runs', filters.userId, filters.teamId, filters.workflowName, filters.from, filters.to], queryFn: () => panelListRuns({limit: 8, userId: filters.userId, teamId: filters.teamId, workflowName: filters.workflowName, from: filters.from, to: filters.to}), enabled: enabled && overview, refetchInterval: 10000});
    const title = overview ? 'Всё под контролем' : user ? 'Активность пользователя' : section === 'execution' ? 'Выполнение и ошибки' : section === 'agents' ? 'Агенты и модели' : section === 'memory' ? 'Память и фоновые операции' : 'Токены и стоимость';
    const chart = series.data?.items.map(item => ({date: item.bucket, input: item.usage.inputTokens, output: item.usage.outputTokens})) ?? [];
    const maximum = Math.max(1, ...(breakdown.data?.items.map(item => item.usage.totalTokens) ?? []));
    const update = (key: string, value: string): void => {const next = new URLSearchParams(search); next.set(key, value); if (!key.endsWith('Page')) resetPages(next); setSearch(next);};
    const pagination = (key: string, current: number, total?: number) => ({current, pageSize: 30, total: Math.min(total ?? 0, 100020), showSizeChanger: false, onChange: (page: number) => {update(key, String(page));}});
    const sourceLink = (value: string | null): ReactNode => {
        if (value === null) return 'Без атрибуции';
        const href = dimensionHref(dimension, value, search);
        return href ? <Link to={href} className="mono">{value}</Link> : <span className="mono">{value}</span>;
    };
    const initialFilters = {...rawFilters, kind: search.get('kind') || defaultKind, timezone: period.timezone, bucket: bucketValue,
        range: error ? undefined : [dayjs(period.from).tz(period.timezone), dayjs(period.to).tz(period.timezone)]};
    return <><PageHeading eyebrow={overview ? 'Sprout / Обзор' : 'Аналитика'} title={title}
        description={overview ? 'Процессы команды, работа агентов и расход ресурсов.' : 'От общего потребления до конкретного вызова — на основе сохранённых данных.'}
        actions={<Select aria-label="Период" value={period.days} onChange={period.setDays} style={{width: 170}} options={[{value: '1', label: 'Сегодня'}, {value: '7', label: '7 дней'}, {value: '30', label: '30 дней'}, {value: '90', label: '90 дней'}, {value: '365', label: 'Год'}, ...(period.days === 'custom' ? [{value: 'custom', label: 'Свой интервал'}] : [])]}/>}/>
        <Collapse style={{marginBottom: 20}} items={[{key: 'filters', label: <Space><FilterOutlined/>Фильтры и интервал <Tag>{Object.keys(rawFilters).length + (filters.kind ? 1 : 0)}</Tag></Space>, children: <AnalyticsFilters key={search.toString()} initial={initialFilters} lockedUser={user ? id : undefined} memory={section === 'memory'} onApply={values => {
            const next = new URLSearchParams(search);
            for (const [key] of filterFields) {const value = values[key]; if (typeof value === 'string' && value.trim()) next.set(key, value.trim()); else next.delete(key);}
            for (const key of ['kind', 'timezone', 'bucket']) {const value = values[key]; if (typeof value === 'string' && value) next.set(key, value); else next.delete(key);}
            if (Array.isArray(values.range) && dayjs.isDayjs(values.range[0]) && dayjs.isDayjs(values.range[1])) {
                const zone = typeof values.timezone === 'string' ? values.timezone : period.timezone;
                next.set('from', dayjs.tz(values.range[0].format('YYYY-MM-DD HH:mm:ss'), zone).toISOString());
                next.set('to', dayjs.tz(values.range[1].format('YYYY-MM-DD HH:mm:ss'), zone).toISOString());
            }
            resetPages(next); setSearch(next);
        }} onReset={() => {const next = new URLSearchParams(); next.set('days', '30'); setSearch(next);}}/>}]}/>
        {error ? <Alert type="error" showIcon title="Проверьте фильтры" description={error}/> : <DataState loading={summary.isPending} error={summary.error}>{summary.data && <>
            <UsageMetrics usage={summary.data.usage}/>
            {(overview || section === 'execution') && <WorkflowDailyActivity filters={filters} timezone={period.timezone}/>}
            {section === 'memory' && <MemoryDailyActivity from={period.from} to={period.to} timezone={period.timezone} teamId={filters.teamId}/>}
            {(overview || section === 'execution') && <div className="metric-grid">
                <MetricCard label="Запуски workflow" value={formatNumber(summary.data.workflows.total)} hint={`${String(summary.data.workflows.active)} сейчас выполняются`}/>
                <MetricCard label="Успешно завершены" value={formatNumber(summary.data.workflows.completed)} hint={`${String(summary.data.workflows.failed)} завершились ошибкой`}/>
                <MetricCard label="Ожидают человека" value={formatNumber(summary.data.workflows.waiting)} hint={`${String(summary.data.workflows.recoveryRequired)} требуют проверки`}/>
                <MetricCard label="Длительность p95" value={formatDuration(summary.data.workflows.durationP95Ms)} hint={`Медиана ${formatDuration(summary.data.workflows.durationP50Ms)}`}/>
            </div>}
            <div className="chart-grid"><Card><div className="chart-title">Потребление во времени</div><div className="chart-subtitle">{period.timezone} · кешированные токены включены во входные</div>
                <DataState loading={series.isPending} error={series.error}><div className="chart-box"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chart} margin={{top: 10, right: 8, left: 0, bottom: 0}}>
                    <defs><linearGradient id="input-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--sprout-green)" stopOpacity={.22}/><stop offset="100%" stopColor="var(--sprout-green)" stopOpacity={.02}/></linearGradient></defs>
                    <CartesianGrid stroke="var(--sprout-line)" vertical={false}/><XAxis dataKey="date" tickFormatter={(value: string) => bucketValue === 'hour' ? value.slice(11, 16) : value.slice(5, 10)} tickLine={false} axisLine={false} fontSize={10} minTickGap={35}/>
                    <YAxis tickFormatter={(value: number) => formatNumber(value)} tickLine={false} axisLine={false} fontSize={10} width={48}/><ChartTooltip contentStyle={{background: 'var(--sprout-surface)', color: 'var(--sprout-text)', border: '1px solid var(--sprout-line)', borderRadius: 10, fontSize: 12}} labelStyle={{color: 'var(--sprout-text)'}} itemStyle={{color: 'var(--sprout-text)'}} cursor={{stroke: 'var(--sprout-muted)', strokeDasharray: '4 4'}}/>
                    <Area type="monotone" dataKey="input" name="Входные" stroke="var(--sprout-green)" strokeWidth={2} fill="url(#input-fill)"/><Area type="monotone" dataKey="output" name="Выходные" stroke="var(--sprout-cyan)" strokeWidth={2} fill="var(--sprout-cyan)" fillOpacity={.08}/>
                </AreaChart></ResponsiveContainer></div></DataState>
            </Card><Card><div className="section-head"><div className="chart-title">Распределение расхода</div><Select value={dimension} aria-label="Группировка" variant="borderless" style={{width: 190}} options={[...dimensions]} onChange={value => {update('dimension', value);}}/></div>
                <DataState loading={breakdown.isPending} error={breakdown.error}>{breakdown.data?.items.slice(0, 6).map(item => <div key={item.key ?? 'unknown'} className="breakdown-row"><div className="breakdown-label">{sourceLink(item.key)}<TokenValue value={item.usage.totalTokens}/></div><Progress percent={Math.round(item.usage.totalTokens / maximum * 100)} showInfo={false} strokeColor="var(--sprout-green)" size="small"/></div>)}{!breakdown.data?.items.length && <div className="empty-page muted">Потребление пока не зарегистрировано</div>}</DataState>
            </Card></div>
            <div className="coverage-note">{summary.data.coverage.warnings.join(' ')} Неполных записей: {summary.data.usage.unknownRecords}; ожидают завершения: {summary.data.usage.pendingRecords}; без инициатора: {summary.data.usage.unattributedRecords}.</div>
            {section === 'execution' && <Card title="Ошибки выполнения workflow" style={{marginBottom: 20}}><DataState loading={failures.isPending} error={failures.error}><Table rowKey="code" size="small" pagination={false} scroll={{x: 850}} dataSource={failures.data?.items ?? []} columns={[
                {title: 'Код ошибки', dataIndex: 'code', render: (value: string) => <Tag color="error">{value}</Tag>}, {title: 'Запуски', dataIndex: 'count'}, {title: 'Последний случай', dataIndex: 'lastSeenAt', render: (value: string) => formatDate(value)},
                {title: 'Сообщение', dataIndex: 'message', ellipsis: true}, {title: '', dataIndex: 'exampleRunId', render: (value: string) => <Link to={`/workflows/runs/${encodeURIComponent(value)}`}>Разобрать →</Link>},
            ]}/></DataState></Card>}
            {overview ? <Card><div className="section-head"><h2>Последние запуски</h2><Link to="/workflows/runs">Все запуски →</Link></div><DataState loading={runs.isPending} error={runs.error}><Table rowKey="id" size="small" pagination={false} scroll={{x: 720}} dataSource={runs.data?.items ?? []} columns={[
                {title: 'Workflow', dataIndex: 'workflowName', render: (value: string, row) => <Link to={`/workflows/runs/${encodeURIComponent(row.id)}`}>{value}</Link>}, {title: 'Статус', dataIndex: 'status', render: (value: string) => <StatusTag status={value}/>}, {title: 'Начало', dataIndex: 'createdAt', render: (value: string) => formatDate(value)}, {title: 'Длительность', dataIndex: 'durationMs', render: (value: number | null) => formatDuration(value)},
            ]}/></DataState></Card> : <Card><Tabs activeKey={search.get('tab') === 'ledger' ? 'ledger' : 'breakdown'} onChange={value => {update('tab', value);}} items={[
                {key: 'breakdown', label: 'Распределение', children: <DataState loading={breakdown.isPending} error={breakdown.error}><div className="section-head"><span className="muted small">CSV содержит текущую страницу</span><CsvButton name="sprout-breakdown" rows={breakdown.data?.items.map(row => ({source: row.key, ...row.usage})) ?? []}/></div><Table rowKey={row => row.key ?? 'unknown'} dataSource={breakdown.data?.items ?? []} size="small" pagination={pagination('breakdownPage', breakdownPage, breakdown.data?.total)} scroll={{x: 850}} columns={[
                    {title: 'Источник', dataIndex: 'key', render: sourceLink}, {title: 'Токены', render: (_, row) => <TokenValue value={row.usage.totalTokens} cached={row.usage.cachedInputTokens}/>},
                    {title: 'Вызовы / запуски', render: (_, row) => formatNumber(row.usage.calls)}, {title: 'Неполный учёт', render: (_, row) => row.usage.unknownRecords ? <Tag color="orange">{row.usage.unknownRecords}</Tag> : '—'}, {title: 'Оценка USD', render: (_, row) => formatMoney(row.usage.estimatedCostUsd)},
                ]}/></DataState>},
                {key: 'ledger', label: 'Журнал вызовов', children: <DataState loading={usage.isPending} error={usage.error}><div className="section-head"><span className="muted small">CSV содержит текущую страницу</span><CsvButton name="sprout-usage" rows={usage.data?.items ?? []}/></div><Table rowKey="id" dataSource={usage.data?.items ?? []} size="small" pagination={pagination('usagePage', usagePage, usage.data?.total)} scroll={{x: 1150}} expandable={{expandedRowRender: row => <JsonView value={row}/>}} columns={[
                    {title: 'Время', dataIndex: 'occurredAt', render: (value: string) => formatDate(value)}, {title: 'Тип', dataIndex: 'kind', render: (value: string) => kinds.find(item => item.value === value)?.label ?? value},
                    {title: 'Модель', dataIndex: 'model', render: (value: string | null) => value ? <Link to={filteredHref(search, 'model', value)}>{value}</Link> : '—'}, {title: 'Учёт', render: (_, row) => <Tag color={row.complete ? 'green' : 'orange'}>{row.complete ? row.status : `${row.status} · неполный`}</Tag>},
                    {title: 'Инициатор / плательщик', render: (_, row) => <div>{row.userId ? <Link to={`/users/${encodeURIComponent(row.userId)}?${search.toString()}`}>{row.userId}</Link> : 'Неизвестен'}<div className="small muted">{row.payerId ? <Link to={filteredHref(search, 'payerId', row.payerId)}>{row.payerId}</Link> : 'Плательщик не установлен'}</div></div>},
                    {title: 'Токены', dataIndex: 'totalTokens', render: (value: number | null, row) => <TokenValue value={value} cached={row.cachedInputTokens}/>}, {title: 'Оценка USD', dataIndex: 'estimatedCostUsd', render: (value: number | null) => formatMoney(value)},
                    {title: 'Связи', render: (_, row) => <Space orientation="vertical" size={0}>{row.workflowRunId && <Link to={`/workflows/runs/${encodeURIComponent(row.workflowRunId)}`}>Запуск →</Link>}{row.sessionId && <Link to={`/sessions/${encodeURIComponent(row.sessionId)}`}>Сессия →</Link>}{row.conversationId && <Link to={`/conversations/${encodeURIComponent(row.conversationId)}`}>Тред →</Link>}</Space>},
                ]}/></DataState>},
            ]}/></Card>}
        </>}</DataState>}
    </>;
}

function AnalyticsFilters({initial, lockedUser, memory, onApply, onReset}: {initial: Record<string, unknown>; lockedUser?: string; memory: boolean; onApply: (values: Record<string, unknown>) => void; onReset: () => void}): ReactNode {
    const [error, setError] = useState<string | null>(null);
    return <Form initialValues={{...initial, ...(lockedUser ? {userId: lockedUser} : {})}} layout="vertical" onFinish={(values: Record<string, unknown>) => {
        try {setError(null); onApply(values);} catch {setError('Проверьте даты и часовой пояс.');}
    }}><div className="chart-grid">{filterFields.map(([key, label]) => <Form.Item key={key} name={key} label={label}><Input disabled={key === 'userId' && Boolean(lockedUser)} allowClear maxLength={key === 'conversationId' ? 1024 : key === 'stepId' || key === 'sessionId' ? 512 : 256}/></Form.Item>)}</div>
        <div className="chart-grid"><Form.Item name="kind" label="Тип работы"><Select allowClear={!memory} options={memory ? kinds.filter(item => item.value === 'formation' || item.value === 'embedding') : kinds}/></Form.Item><Form.Item name="timezone" label="Часовой пояс графика и интервала" rules={[{required: true}]}><Input placeholder="Asia/Nicosia"/></Form.Item></div>
        <div className="chart-grid"><Form.Item name="range" label="Интервал · начало включено, конец исключён" extra="До 365 дней. Время указано в выбранном часовом поясе."><DatePicker.RangePicker showTime style={{width: '100%'}}/></Form.Item><Form.Item name="bucket" label="Шаг графика"><Select options={[{value: 'hour', label: 'Час'}, {value: 'day', label: 'День'}, {value: 'week', label: 'Неделя'}]}/></Form.Item></div>
        {error && <Alert type="error" title={error}/>}<Space><Button type="primary" htmlType="submit">Применить фильтры</Button><Button onClick={onReset}>Сбросить</Button></Space>
    </Form>;
}

function pageNumber(raw: string | null): number {const value = Number(raw ?? 1); return Number.isInteger(value) && value > 0 && value <= 3334 ? value : 1;}
function resetPages(search: URLSearchParams): void {search.delete('breakdownPage'); search.delete('usagePage');}
function filteredHref(search: URLSearchParams, key: string, value: string): string {const next = new URLSearchParams(search); next.set(key, value); next.set('tab', 'ledger'); resetPages(next); return `/analytics/tokens?${next.toString()}`;}
function dimensionHref(dimension: Dimension, value: string, search: URLSearchParams): string | null {
    if (dimension === 'user') return `/users/${encodeURIComponent(value)}?${search.toString()}`;
    if (dimension === 'session') return `/sessions/${encodeURIComponent(value)}`;
    if (dimension === 'thread') return `/conversations/${encodeURIComponent(value)}`;
    const filter = {workflow: 'workflowName', executingWorkflow: null, step: 'stepId', team: 'teamId', payer: 'payerId', agent: 'agent', model: 'model', provider: 'provider', kind: 'kind', status: null}[dimension];
    return filter ? filteredHref(search, filter, value) : null;
}

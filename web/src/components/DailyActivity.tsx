import {useState} from 'react';
import {Link} from 'react-router-dom';
import {useQuery} from '@tanstack/react-query';
import {Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis} from 'recharts';
import dayjs from 'dayjs';
import {getPanelWorkflowDaily, getPanelMemoryDaily} from '../api/generated/panel';
import {Alert, Card, Input, Select, Space, Table, Tag} from '../ui';
import {DataState, formatDate} from './common';
import {usePanelSession} from '../App';

type WorkflowQuery = NonNullable<Parameters<typeof getPanelWorkflowDaily>[0]>;
export function WorkflowDailyActivity({filters, timezone}: {filters: WorkflowQuery; timezone: string}) {
    const [includeChildren, setIncludeChildren] = useState<'true' | 'false'>('false');
    const query = {...filters, timezone, includeChildren};
    const daily = useQuery({queryKey: ['workflow-daily', query], queryFn: () => getPanelWorkflowDaily(query), refetchInterval: 15000});
    const link = (day: {from: string; to: string}, status?: string): string => {
        const parameters = new URLSearchParams({from: day.from, to: day.to, includeChildren});
        for (const key of ['teamId', 'workflowName', 'userId'] as const) if (filters[key]) parameters.set(key, filters[key]);
        if (status) parameters.set('status', status);
        return `/workflows/runs?${parameters.toString()}`;
    };
    return <Card title="Запуски по дням" style={{marginTop: 20}} extra={<Select aria-label="Дочерние запуски" value={includeChildren} style={{width: 260}} onChange={setIncludeChildren} options={[{value: 'false', label: 'Только корневые запуски'}, {value: 'true', label: 'Включая дочерние запуски'}]}/>}>
        <p className="muted small">Часовой пояс: {timezone}. Итог относится к дню создания запуска и обновляется после завершения. Доля ошибок — ошибочные запуски и требующие восстановления / все запуски. Повторы инструментов не создают новые запуски.</p>
        <DataState loading={daily.isPending} error={daily.error}>
            <div style={{height: 260}}><ResponsiveContainer><BarChart data={daily.data?.items}><CartesianGrid strokeDasharray="3 3"/><XAxis dataKey="day"/><YAxis allowDecimals={false}/><Tooltip/><Legend/><Bar dataKey="completed" name="Завершены" stackId="status" fill="#42a27c"/><Bar dataKey="failed" name="Ошибка" stackId="status" fill="#d85a65"/><Bar dataKey="recoveryRequired" name="Проверка исхода" stackId="status" fill="#c9913f"/><Bar dataKey="active" name="Выполняются" stackId="status" fill="#5b8fd4"/><Bar dataKey="cancelled" name="Отменены" stackId="status" fill="#8b91a0"/></BarChart></ResponsiveContainer></div>
            <Table rowKey="day" size="small" dataSource={daily.data?.items} pagination={{pageSize: 14}} columns={[
                {title: 'День', dataIndex: 'day', render: (value: string, row) => <Link to={link(row)}>{value}</Link>},
                {title: 'Всего', dataIndex: 'total', render: (value: number, row) => <Link to={link(row)}>{value}</Link>},
                {title: 'Завершены', dataIndex: 'completed', render: (value: number, row) => <Link to={link(row, 'completed')}>{value}</Link>},
                {title: 'Ошибка', dataIndex: 'failed', render: (value: number, row) => <Link to={link(row, 'failed')}>{value}</Link>},
                {title: 'Проверка исхода', dataIndex: 'recoveryRequired', render: (value: number, row) => <Link to={link(row, 'recovery_required')}>{value}</Link>},
                {title: 'Выполняются', dataIndex: 'active'}, {title: 'Доля ошибок', dataIndex: 'failureRate', render: (value: number) => `${(value * 100).toFixed(1)}%`},
            ]}/>
        </DataState>
    </Card>;
}

export function MemoryDailyActivity({from, to, timezone, teamId: selectedTeam}: {from: string; to: string; timezone: string; teamId?: string}) {
    const session = usePanelSession();
    const [entity, setEntity] = useState('');
    const teamId = selectedTeam ?? session.user.teamId;
    const query = {teamId, from: dayjs(from).tz(timezone).format('YYYY-MM-DD'), to: dayjs(to).subtract(1, 'millisecond').tz(timezone).format('YYYY-MM-DD'), timezone, entity: entity || undefined};
    const daily = useQuery({queryKey: ['memory-daily', query], queryFn: () => getPanelMemoryDaily(query), refetchInterval: 15000});
    return <Card title="Изменения и использование памяти по дням" style={{marginTop: 20}} extra={<Input.Search aria-label="Тип памяти для статистики" placeholder="Все типы памяти" onSearch={setEntity}/>}>
        <Space wrap><Tag>Команда: {teamId}</Tag><Tag>{timezone}</Tag></Space>
        <p className="muted small">Создание и содержательные изменения учитываются после подтверждённой записи. Использование означает фактическую передачу агенту или шагу workflow; найденные и отброшенные записи не учитываются. История различает эти этапы. Обновления доступа и эмбеддингов исключены.</p>
        {daily.data && <Alert type="info" title={daily.data.coverage.startedAt ? `Учёт с ${formatDate(daily.data.coverage.startedAt)}` : 'Исторических данных пока нет'} description="Нет данных до начала учёта и за пределами 365 дней. Первый день может быть неполным. Ноль означает день, за который учёт уже велся."/>}
        <DataState loading={daily.isPending} error={daily.error}>
            <div style={{height: 250}}><ResponsiveContainer><BarChart data={daily.data?.days}><CartesianGrid strokeDasharray="3 3"/><XAxis dataKey="date"/><YAxis allowDecimals={false}/><Tooltip/><Legend/><Bar dataKey="created" name="Созданы" fill="#42a27c"/><Bar dataKey="changed" name="Изменены, уникальные" fill="#c9913f"/><Bar dataKey="usageHits" name="Передачи" fill="#5b8fd4"/></BarChart></ResponsiveContainer></div>
            <Table rowKey="date" size="small" pagination={{pageSize: 14}} dataSource={daily.data?.days} columns={[
                {title: 'День', dataIndex: 'date', render: (value: string, row) => <>{value}{row.partial && <Tag>Неполный</Tag>}</>},
                ...(['created', 'changed', 'usageHits', 'distinctUsed'] as const).map((key, index) => ({title: ['Созданы', 'Изменены, уникальные', 'Передачи', 'Использованы, уникальные'][index], dataIndex: key, render: (value: number | null) => value === null ? 'Нет данных' : value})),
                {title: 'Источники использования', render: (_, row) => Object.entries(row.sources).map(([source, count]) => `${source}: ${count}`).join(' · ') || '—'},
            ]}/>
        </DataState>
    </Card>;
}

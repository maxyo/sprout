import {useState} from 'react';
import {Link, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery} from '@tanstack/react-query';
import {ApartmentOutlined, EditOutlined, PlayCircleOutlined, PlusOutlined} from '@ant-design/icons';
import {
    getPanelWorkflowStats,
    getPanelWorkflowStepStats,
    getPanelWorkflowErrors,
    panelGetWorkflow,
    panelListWorkflows,
    panelLaunchWorkflow,
    createWorkflowDraft,
    getWorkflowSource,
} from '../api/generated/panel';
import {Alert, Button, Card, Descriptions, Input, Modal, Select, Table, Tabs, Tag} from '../ui';
import {
    DataState,
    JsonView,
    MetricCard,
    PageHeading,
    TokenValue,
    formatDate,
    formatDuration,
    formatMoney,
    formatNumber,
} from '../components/common';
import WorkflowGraph from '../components/WorkflowGraph';
import {SchemaForm} from '../components/SchemaForm';
import {UsageMetrics, useAnalyticsPeriod} from './AnalyticsPage';
import RunsPage from './RunsPage';
import {usePanelSession} from '../App';

export default function WorkflowsPage() {
    const {name} = useParams();
    const navigate = useNavigate();
    const session = usePanelSession();
    const [search, setSearch] = useSearchParams();
    const [launch, setLaunch] = useState(false);
    const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
    const page = Math.max(1, Number(search.get('page')) || 1);
    const query = search.get('q') ?? '';
    const catalog = useQuery({
        queryKey: ['workflows', query, page],
        queryFn: () => panelListWorkflows({search: query, limit: 30, offset: (page - 1) * 30}),
        enabled: !name,
    });
    const workflow = useQuery({
        queryKey: ['workflow', name],
        queryFn: () => panelGetWorkflow(encodeURIComponent(name ?? '')),
        enabled: Boolean(name),
    });
    const start = useMutation({
        mutationFn: (inputs: Parameters<typeof panelLaunchWorkflow>[0]['inputs']) =>
            panelLaunchWorkflow({workflowName: name ?? '', inputs, idempotencyKey: requestKey}),
        onSuccess: (result) => {
            void navigate(`/workflows/runs/${encodeURIComponent(result.runId)}`);
        },
    });
    const edit = useMutation({
        mutationFn: async () => {
            if (workflow.data?.managedRef) return {id: workflow.data.managedRef.id};
            const source = await getWorkflowSource({name: name ?? ''});
            return createWorkflowDraft({
                teamId: session.user.teamId,
                name: source.name,
                yaml: source.yaml,
                origin: {type: 'package', workflowName: source.name},
            });
        },
        onSuccess: (draft) => {
            void navigate(`/workflows/drafts/${draft.id}`);
        },
    });
    if (!name)
        return (
            <>
                <PageHeading
                    eyebrow="Workflow / Каталог"
                    title="Процессы вашей команды"
                    description="Запускайте готовые процессы и создавайте свои. Каждый запуск сохраняет историю шагов и расход ресурсов."
                    actions={
                        <Link to="/workflows/drafts?create=1">
                            <Button type="primary" icon={<PlusOutlined />}>
                                Создать workflow
                            </Button>
                        </Link>
                    }
                />
                <Card>
                    <div className="section-head">
                        <Input.Search
                            placeholder="Найти workflow"
                            aria-label="Поиск workflow"
                            defaultValue={query}
                            onSearch={(value) => {
                                setSearch({q: value});
                            }}
                            style={{maxWidth: 360}}
                        />
                        <span className="muted small">{catalog.data?.total ?? 0} процессов</span>
                    </div>
                    <DataState loading={catalog.isPending} error={catalog.error} empty={!catalog.data?.items.length}>
                        <div className="workflow-catalog">
                            {catalog.data?.items.map((item) => (
                                <Link
                                    className="workflow-card"
                                    key={item.name}
                                    to={`/workflows/catalog/${encodeURIComponent(item.name)}`}
                                >
                                    <div className="workflow-card-icon">
                                        <ApartmentOutlined />
                                    </div>
                                    <h2>{item.displayName ?? item.name}</h2>
                                    <p>{item.description ?? item.goal ?? 'Описание пока не задано'}</p>
                                    <div className="workflow-card-footer">
                                        <Tag>{item.packageName}</Tag>
                                        <span className="muted small">{item.packageVersion}</span>
                                    </div>
                                    {!item.canRun && <span className="small muted">{item.unavailableReason}</span>}
                                </Link>
                            ))}
                        </div>
                    </DataState>
                    <div className="section-head" style={{marginTop: 20}}>
                        <Button
                            disabled={page <= 1}
                            onClick={() => {
                                setSearch({q: query, page: String(page - 1)});
                            }}
                        >
                            Назад
                        </Button>
                        <span>{page}</span>
                        <Button
                            disabled={page * 30 >= (catalog.data?.total ?? 0)}
                            onClick={() => {
                                setSearch({q: query, page: String(page + 1)});
                            }}
                        >
                            Далее
                        </Button>
                    </div>
                </Card>
            </>
        );
    const data = workflow.data;
    return (
        <>
            <PageHeading
                eyebrow="Workflow / Каталог"
                title={data?.displayName ?? name}
                description={data?.description ?? data?.goal ?? undefined}
                actions={
                    <>
                        <Button
                            icon={<EditOutlined />}
                            loading={edit.isPending}
                            onClick={() => {
                                edit.mutate();
                            }}
                        >
                            Редактировать
                        </Button>
                        <Button
                            type="primary"
                            icon={<PlayCircleOutlined />}
                            disabled={!data?.canRun}
                            onClick={() => {
                                setRequestKey(crypto.randomUUID());
                                setLaunch(true);
                            }}
                        >
                            Запустить
                        </Button>
                    </>
                }
            />
            {edit.error && <Alert type="error" title={edit.error.message} />}
            <DataState loading={workflow.isPending} error={workflow.error}>
                {data && (
                    <>
                        {!data.canRun && <Alert type="warning" title={data.unavailableReason ?? 'Запуск недоступен'} />}
                        <Tabs
                            activeKey={search.get('tab') ?? 'overview'}
                            onChange={(tab) => {
                                const next = new URLSearchParams(search);
                                next.set('tab', tab);
                                setSearch(next);
                            }}
                            items={[
                                {
                                    key: 'overview',
                                    label: 'Обзор',
                                    children: (
                                        <>
                                            <Card>
                                                <Descriptions
                                                    size="small"
                                                    column={3}
                                                    items={[
                                                        {key: 'package', label: 'Пакет', children: data.packageName},
                                                        {
                                                            key: 'version',
                                                            label: 'Версия',
                                                            children: data.packageVersion,
                                                        },
                                                        {key: 'steps', label: 'Шагов', children: data.steps.length},
                                                    ]}
                                                />
                                            </Card>
                                            <div className="workflow-graph">
                                                <WorkflowGraph steps={data.steps} />
                                            </div>
                                        </>
                                    ),
                                },
                                {key: 'runs', label: 'Запуски', children: <RunsPage workflowName={name} />},
                                {key: 'analytics', label: 'Аналитика', children: <WorkflowAnalytics name={name} />},
                                {
                                    key: 'steps',
                                    label: 'Шаги и ошибки',
                                    children: <WorkflowAnalytics name={name} stepsOnly />,
                                },
                                {
                                    key: 'contracts',
                                    label: 'Контракты',
                                    children: (
                                        <div className="chart-grid">
                                            <Card title="Входные данные">
                                                <JsonView value={data.inputSchema} />
                                            </Card>
                                            <Card title="Результат">
                                                <JsonView value={data.outputSchema} />
                                            </Card>
                                        </div>
                                    ),
                                },
                                {
                                    key: 'versions',
                                    label: 'Редактор и версии',
                                    children: (
                                        <Card>
                                            <p>
                                                Откройте черновик для редактирования графа и YAML, проверки, публикации
                                                и возврата к предыдущей версии.
                                            </p>
                                            <Button
                                                loading={edit.isPending}
                                                onClick={() => {
                                                    edit.mutate();
                                                }}
                                            >
                                                Открыть редактор
                                            </Button>
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'schedules',
                                    label: 'Расписания',
                                    children: (
                                        <Card>
                                            <Link to={`/workflows/schedules?workflowName=${encodeURIComponent(name)}`}>
                                                Расписания и триггеры этого workflow →
                                            </Link>
                                        </Card>
                                    ),
                                },
                            ]}
                        />
                    </>
                )}
            </DataState>
            <Modal
                title={`Запустить ${name}`}
                open={launch}
                onCancel={() => {
                    setLaunch(false);
                }}
                footer={null}
                destroyOnHidden
                width={720}
            >
                {data && (
                    <SchemaForm
                        schema={data.inputSchema}
                        onSubmit={(inputs) => {
                            start.mutate(inputs);
                        }}
                        loading={start.isPending}
                        submitLabel="Запустить workflow"
                    />
                )}
                {start.error && <Alert type="error" title={start.error.message} />}
            </Modal>
        </>
    );
}

function WorkflowAnalytics({name, stepsOnly = false}: {name: string; stepsOnly?: boolean}) {
    const period = useAnalyticsPeriod();
    const filter = {from: period.from, to: period.to};
    const stats = useQuery({
        queryKey: ['workflow-stats', name, filter],
        queryFn: () => getPanelWorkflowStats(encodeURIComponent(name), filter),
    });
    const steps = useQuery({
        queryKey: ['workflow-step-stats', name, filter],
        queryFn: () => getPanelWorkflowStepStats(encodeURIComponent(name), filter),
    });
    const errors = useQuery({
        queryKey: ['workflow-errors', name, filter],
        queryFn: () => getPanelWorkflowErrors(encodeURIComponent(name), filter),
    });
    return (
        <>
            <div className="section-head">
                <h2>{stepsOnly ? 'Исполнение шагов' : 'Статистика workflow'}</h2>
                <Select
                    value={period.days}
                    onChange={period.setDays}
                    options={['7', '30', '90', '365'].map((value) => ({value, label: `${value} дней`}))}
                />
            </div>
            <DataState loading={stats.isPending} error={stats.error}>
                {stats.data && !stepsOnly && (
                    <>
                        <UsageMetrics usage={stats.data.usage} />
                        <div className="metric-grid">
                            <MetricCard label="Запуски" value={formatNumber(stats.data.workflows.total)} />
                            <MetricCard label="Завершены" value={formatNumber(stats.data.workflows.completed)} />
                            <MetricCard label="Ошибки" value={formatNumber(stats.data.workflows.failed)} />
                            <MetricCard
                                label="Длительность p95"
                                value={formatDuration(stats.data.workflows.durationP95Ms)}
                            />
                        </div>
                    </>
                )}
            </DataState>
            <Card title="По шагам">
                <Table
                    rowKey={(row) => `${row.workflowName}:${row.stepId}`}
                    dataSource={steps.data?.items ?? []}
                    loading={steps.isPending}
                    size="small"
                    scroll={{x: 800}}
                    columns={[
                        {title: 'Шаг', dataIndex: 'stepId'},
                        {title: 'Тип', dataIndex: 'stepType'},
                        {title: 'Попытки', dataIndex: 'attempts'},
                        {title: 'Ошибки', dataIndex: 'failed'},
                        {title: 'Повторы', dataIndex: 'retries'},
                        {
                            title: 'Среднее время',
                            dataIndex: 'averageDurationMs',
                            render: (value: number | null) => formatDuration(value),
                        },
                        {title: 'Токены', render: (_, row) => <TokenValue value={row.usage.totalTokens} />},
                        {title: 'Оценка USD', render: (_, row) => formatMoney(row.usage.estimatedCostUsd)},
                    ]}
                />
            </Card>
            <Card title="Ошибки" style={{marginTop: 16}}>
                <Table
                    rowKey="code"
                    dataSource={errors.data?.items ?? []}
                    loading={errors.isPending}
                    size="small"
                    columns={[
                        {title: 'Код', dataIndex: 'code'},
                        {title: 'Количество', dataIndex: 'count'},
                        {title: 'Последняя', dataIndex: 'lastSeenAt', render: (value: string) => formatDate(value)},
                        {title: 'Сообщение', dataIndex: 'message', ellipsis: true},
                        {
                            title: 'Пример',
                            dataIndex: 'exampleRunId',
                            render: (value: string | null) =>
                                value ? (
                                    <Link to={`/workflows/runs/${encodeURIComponent(value)}`}>Открыть →</Link>
                                ) : (
                                    '—'
                                ),
                        },
                    ]}
                />
            </Card>
        </>
    );
}

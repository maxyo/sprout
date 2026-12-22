import {JsonPayloadView} from '../components/JsonPayloadView';
import {useMemo, useState} from 'react';
import {Link, useParams, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {ReloadOutlined, StopOutlined} from '@ant-design/icons';
import {
    getPanelAnalyticsSummary,
    listPanelUsage,
    panelAnswerRunQuestions,
    panelCancelRun,
    panelGetRun,
    panelGetRunPayload,
    panelGetStepPayload,
    panelGetRunQuestions,
    panelGetRunStep,
    panelListRuns,
} from '../api/generated/panel';
import {Alert, Button, Card, Descriptions, Drawer, Form, Input, Popconfirm, Select, Table, Tabs, Timeline} from '../ui';
import {
    CsvButton,
    DataState,
    JsonView,
    PageHeading,
    StatusTag,
    TokenValue,
    formatDate,
    formatDuration,
    formatMoney,
} from '../components/common';
import ToolCallHistory from '../components/ToolCallHistory';
import WorkflowGraph from '../components/WorkflowGraph';
import {UsageMetrics} from './AnalyticsPage';

type ReportStep = NonNullable<Awaited<ReturnType<typeof panelGetRun>>['report']>['steps'][number];
const statuses = ['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'recovery_required'] as const;
export default function RunsPage({workflowName}: {workflowName?: string}) {
    const {id: routeId} = useParams();
    const id = workflowName ? undefined : routeId;
    const client = useQueryClient();
    const [search, setSearch] = useSearchParams();
    const [selected, setSelected] = useState<ReportStep | null>(null);
    const status = statuses.find((value) => value === search.get('status'));
    const page = Math.max(1, Number(search.get('page')) || 1);
    const [retained] = useState(() => {
        const end = Date.now();
        return {from: new Date(end - 365 * 86400000).toISOString(), to: new Date(end).toISOString()};
    });
    const filter = {
        limit: 30,
        offset: (page - 1) * 30,
        workflowName: workflowName ?? search.get('workflowName') ?? undefined,
        from: search.get('from') ?? undefined,
        to: search.get('to') ?? undefined,
        includeChildren: search.get('includeChildren') === 'true' ? 'true' as const : 'false' as const,
        status,
        userId: search.get('userId') ?? undefined,
        teamId: search.get('teamId') ?? undefined,
    };
    const list = useQuery({
        queryKey: ['runs', filter],
        queryFn: () => panelListRuns(filter),
        enabled: !id,
        refetchInterval: 10000,
    });
    const run = useQuery({
        queryKey: ['run', id],
        queryFn: () => panelGetRun(encodeURIComponent(id ?? '')),
        enabled: Boolean(id),
        refetchInterval: (query) =>
            query.state.data && ['queued', 'running', 'waiting', 'cancelling'].includes(query.state.data.run.status)
                ? 5000
                : false,
    });
    const usage = useQuery({
        queryKey: ['run-usage', id],
        queryFn: () => getPanelAnalyticsSummary({...retained, workflowRunId: id}),
        enabled: Boolean(id),
        refetchInterval: 15000,
    });
    const ledger = useQuery({
        queryKey: ['run-ledger', id],
        queryFn: () => listPanelUsage({...retained, workflowRunId: id, limit: 200}),
        enabled: Boolean(id),
    });
    const detail = useQuery({
        queryKey: ['run-step', id, selected?.stateScope, selected?.stepId],
        queryFn: () =>
            panelGetRunStep(encodeURIComponent(id ?? ''), encodeURIComponent(selected?.stepId ?? ''), {
                stateScope: selected?.stateScope ?? '',
            }),
        enabled: Boolean(id && selected),
    });
    const questions = useQuery({
        queryKey: ['run-questions', id, run.data?.report?.revision],
        queryFn: () => panelGetRunQuestions(encodeURIComponent(id ?? '')),
        enabled: Boolean(id) && run.data?.run.status === 'waiting',
    });
    const graphSteps = useMemo(() => {
        const data = run.data;
        if (!data?.graph) return [];
        const report = data.report;
        return data.graph.steps.map(node => {
            const state = report?.steps.find(step => step.stateScope === report.rootStateScope && step.stepId === node.id);
            return {...node, status: state?.status, durationMs: state?.durationMs};
        });
    }, [run.data]);
    const cancel = useMutation({
        mutationFn: () => panelCancelRun(encodeURIComponent(id ?? ''), run.data?.run.status === 'recovery_required' ? {
            recoveryResolution: {reason: 'Администратор остановил восстановление с сохранением неизвестного исхода внешних действий.', evidence: []},
        } : {}),
        onSuccess: () => client.invalidateQueries({queryKey: ['run', id]}),
    });
    const answers = useMutation({
        mutationFn: (values: Record<string, string>) => {
            if (questions.data?.status !== 'ok') throw new Error('Набор вопросов недоступен');
            return panelAnswerRunQuestions(encodeURIComponent(id ?? ''), {
                questionSetId: questions.data.tuple.questionSetId,
                questionSetRevision: questions.data.tuple.questionSetRevision,
                answers: values,
            });
        },
        onSuccess: async () => {
            await client.invalidateQueries({queryKey: ['run', id]});
            await client.invalidateQueries({queryKey: ['run-questions', id]});
        },
    });
    if (!id)
        return (
            <>
                {!workflowName && (
                    <PageHeading
                        eyebrow="Workflow / Запуски"
                        title="История выполнения"
                        description="Текущие запуски, результаты, ошибки и каждый шаг процесса."
                        actions={
                            <Button
                                icon={<ReloadOutlined />}
                                onClick={() => {
                                    void list.refetch();
                                }}
                            >
                                Обновить
                            </Button>
                        }
                    />
                )}
                <Card>
                    <div className="section-head">
                        <Select
                            placeholder="Все статусы"
                            aria-label="Статус запуска"
                            allowClear
                            value={status}
                            style={{width: 200}}
                            options={statuses.map((value) => ({value, label: <StatusTag status={value} />}))}
                            onChange={(value: string | undefined) => {
                                const next = new URLSearchParams(search);
                                if (value) next.set('status', value);
                                else next.delete('status');
                                next.delete('page');
                                setSearch(next);
                            }}
                        />
                        <CsvButton name="sprout-runs" rows={list.data?.items ?? []} />
                    </div>
                    <DataState loading={list.isPending} error={list.error}>
                        <Table
                            rowKey="id"
                            dataSource={list.data?.items ?? []}
                            size="small"
                            scroll={{x: 760}}
                            pagination={{
                                current: page,
                                pageSize: 30,
                                total: list.data?.total ?? 0,
                                showSizeChanger: false,
                                onChange: (value) => {
                                    const next = new URLSearchParams(search);
                                    next.set('page', String(value));
                                    setSearch(next);
                                },
                            }}
                            columns={[
                                {
                                    title: 'Workflow',
                                    dataIndex: 'workflowName',
                                    render: (value: string, row) => (
                                        <Link to={`/workflows/runs/${encodeURIComponent(row.id)}`}>
                                            {row.displayName ?? value}
                                        </Link>
                                    ),
                                },
                                {
                                    title: 'Статус',
                                    dataIndex: 'status',
                                    render: (value: string) => <StatusTag status={value} />,
                                },
                                {title: 'Начало', dataIndex: 'createdAt', render: (value: string) => formatDate(value)},
                                {
                                    title: 'Длительность',
                                    dataIndex: 'durationMs',
                                    render: (value: number | null) => formatDuration(value),
                                },
                                {
                                    title: 'Пользователь',
                                    dataIndex: 'createdByUserId',
                                    render: (value: string) => (
                                        <Link to={`/users/${encodeURIComponent(value)}`}>{value}</Link>
                                    ),
                                },
                                {title: 'Канал', dataIndex: 'channel'},
                            ]}
                        />
                    </DataState>
                </Card>
            </>
        );
    const data = run.data;
    const step = detail.data;
    return (
        <>
            <PageHeading
                eyebrow="Workflow / Запуск"
                title={data?.run.displayName ?? data?.run.workflowName ?? 'Запуск'}
                description={id}
                actions={
                    <>
                        {data && <StatusTag status={data.run.status} />}
                        <Popconfirm
                            title="Остановить этот запуск?"
                            description={data?.run.status === 'recovery_required' ? 'Восстановление будет остановлено. Исход внешних действий останется неизвестным; история сохранится, повторной публикации не будет.' : 'Движок завершит отмену с учётом выполняющихся действий.'}
                            onConfirm={async () => {
                                await cancel.mutateAsync();
                            }}
                        >
                            <Button
                                danger
                                icon={<StopOutlined aria-hidden="true" />}
                                loading={cancel.isPending}
                                disabled={!data || !['queued', 'running', 'waiting', 'recovery_required'].includes(data.run.status)}
                            >
                                Отменить
                            </Button>
                        </Popconfirm>
                    </>
                }
            />
            {cancel.error && <Alert type="error" title={cancel.error.message} />}
            <DataState loading={run.isPending} error={run.error}>
                {data && (
                    <>
                        {usage.data && <UsageMetrics usage={usage.data.usage} />}
                        <Card>
                            <Descriptions
                                column={3}
                                size="small"
                                items={[
                                    {
                                        key: 'workflow',
                                        label: 'Workflow',
                                        children: (
                                            <Link
                                                to={`/workflows/catalog/${encodeURIComponent(data.run.workflowName)}`}
                                            >
                                                {data.run.displayName ?? data.run.workflowName}
                                            </Link>
                                        ),
                                    },
                                    {
                                        key: 'user',
                                        label: 'Пользователь',
                                        children: (
                                            <Link to={`/users/${encodeURIComponent(data.run.createdByUserId)}`}>
                                                {data.run.createdByUserId}
                                            </Link>
                                        ),
                                    },
                                    {key: 'team', label: 'Команда', children: data.run.teamId ?? '—'},
                                    {key: 'start', label: 'Начало', children: formatDate(data.run.startedAt)},
                                    {key: 'end', label: 'Окончание', children: formatDate(data.run.finishedAt)},
                                    {
                                        key: 'duration',
                                        label: 'Длительность',
                                        children: formatDuration(data.run.durationMs),
                                    },
                                ]}
                            />
                        </Card>
                        {data.run.error && (
                            <Alert
                                type="error"
                                title="Ошибка запуска"
                                description={data.run.error}
                                style={{marginTop: 16}}
                            />
                        )}
                        {questions.data?.status === 'ok' && (
                            <Card title="Нужен ваш ответ" style={{marginTop: 16}}>
                                <Form
                                    layout="vertical"
                                    onFinish={(values: Record<string, string>) => {
                                        answers.mutate(values);
                                    }}
                                    key={questions.data.tuple.questionSetRevision}
                                >
                                    {questions.data.questions.map((question) => (
                                        <Form.Item
                                            key={question.id}
                                            name={question.id}
                                            label={question.prompt}
                                            rules={[{required: question.required, message: 'Введите ответ'}]}
                                        >
                                            <Input.TextArea rows={2} maxLength={10000} />
                                        </Form.Item>
                                    ))}
                                    <Button type="primary" htmlType="submit" loading={answers.isPending}>
                                        Отправить ответы
                                    </Button>
                                </Form>
                                {answers.error && <Alert type="error" title={answers.error.message} />}
                            </Card>
                        )}
                        {questions.data?.status === 'not_responder' && (
                            <Alert
                                type="info"
                                title="Запуск ожидает ответа назначенного участника"
                                style={{marginTop: 16}}
                            />
                        )}
                        <Tabs
                            style={{marginTop: 20}}
                            items={[
                                {
                                    key: 'graph',
                                    label: 'Граф запуска',
                                    children: data.graph ? (
                                        <>
                                            <div className="small muted mono">{data.graph.graphDigest}</div>
                                            <div className="workflow-graph">
                                                <WorkflowGraph
                                                    steps={graphSteps}
                                                    selectedId={selected?.stepId}
                                                    onSelect={(stepId) => {
                                                        const report = data.report;
                                                        const step = report?.steps.find(
                                                            (row) =>
                                                                row.stateScope === report.rootStateScope &&
                                                                row.stepId === stepId,
                                                        );
                                                        if (step) setSelected(step);
                                                    }}
                                                />
                                            </div>
                                        </>
                                    ) : (
                                        <Alert
                                            type="info"
                                            title="Сохранённый граф этого запуска недоступен. История шагов показана на соседней вкладке."
                                        />
                                    ),
                                },
                                {
                                    key: 'steps',
                                    label: 'Шаги',
                                    children: (
                                        <Card>
                                            {data.report ? (
                                                <Table
                                                    rowKey={(row) => `${row.stateScope}:${row.stepId}`}
                                                    dataSource={data.report.steps}
                                                    size="small"
                                                    scroll={{x: 720}}
                                                    columns={[
                                                        {
                                                            title: 'Шаг',
                                                            dataIndex: 'stepId',
                                                            render: (value: string, row) => (
                                                                <Button
                                                                    type="link"
                                                                    style={{padding: 0}}
                                                                    onClick={() => {
                                                                        setSelected(row);
                                                                    }}
                                                                >
                                                                    {value}
                                                                </Button>
                                                            ),
                                                        },
                                                        {title: 'Область', dataIndex: 'stateScope', ellipsis: true},
                                                        {title: 'Тип', dataIndex: 'kind'},
                                                        {
                                                            title: 'Статус',
                                                            dataIndex: 'status',
                                                            render: (value: string) => <StatusTag status={value} />,
                                                        },
                                                        {title: 'Попытка', dataIndex: 'attempt'},
                                                        {
                                                            title: 'Время',
                                                            dataIndex: 'durationMs',
                                                            render: (value: number | null) => formatDuration(value),
                                                        },
                                                        {title: 'Ошибка', dataIndex: 'errorSummary', ellipsis: true},
                                                    ]}
                                                />
                                            ) : (
                                                <Alert type="info" title="Подробности выполнения не сохранились" />
                                            )}
                                            {data.report?.truncated && (
                                                <Alert type="info" title="Показана ограниченная часть отчёта" />
                                            )}
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'timeline',
                                    label: 'Хронология',
                                    children: (
                                        <Card>
                                            <Timeline
                                                items={[
                                                    {title: formatDate(data.run.createdAt), content: 'Создан'},
                                                    ...(data.run.startedAt
                                                        ? [
                                                              {
                                                                  title: formatDate(data.run.startedAt),
                                                                  content: 'Начало выполнения',
                                                              },
                                                          ]
                                                        : []),
                                                    ...(data.run.finishedAt
                                                        ? [
                                                              {
                                                                  title: formatDate(data.run.finishedAt),
                                                                  content: <StatusTag status={data.run.status} />,
                                                              },
                                                          ]
                                                        : []),
                                                ]}
                                            />
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'usage',
                                    label: 'Токены и вызовы',
                                    children: (
                                        <Card>
                                            <CsvButton name={`run-${id}-usage`} rows={ledger.data?.items ?? []} />
                                            <Table
                                                rowKey="id"
                                                dataSource={ledger.data?.items ?? []}
                                                size="small"
                                                columns={[
                                                    {
                                                        title: 'Время',
                                                        dataIndex: 'occurredAt',
                                                        render: (value: string) => formatDate(value),
                                                    },
                                                    {title: 'Шаг', dataIndex: 'stepId'},
                                                    {title: 'Агент', dataIndex: 'agent'},
                                                    {title: 'Модель', dataIndex: 'model'},
                                                    {
                                                        title: 'Токены',
                                                        dataIndex: 'totalTokens',
                                                        render: (value: number | null) => <TokenValue value={value} />,
                                                    },
                                                    {title: 'Кеш', dataIndex: 'cachedInputTokens'},
                                                    {
                                                        title: 'Оценка USD',
                                                        dataIndex: 'estimatedCostUsd',
                                                        render: (value: number | null) => formatMoney(value),
                                                    },
                                                ]}
                                            />
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'tools',
                                    label: 'Инструменты',
                                    children: <ToolCallHistory filters={{workflowRunId: id}} />,
                                },
                                {
                                    key: 'output',
                                    label: 'Результат',
                                    children: (
                                        <Card>
                                            <JsonPayloadView key={`run-output:${id}`} sourceId={`run-output:${id}`} value={data.outputJson ?? 'Результат отсутствует'} loadPage={range => panelGetRunPayload(encodeURIComponent(id), range)}/>
                                        </Card>
                                    ),
                                },
                            ]}
                        />
                    </>
                )}
            </DataState>
            <Drawer
                title={selected?.stepId ?? 'Шаг'}
                open={Boolean(selected)}
                onClose={() => {
                    setSelected(null);
                }}
                size="large"
            >
                <DataState loading={detail.isPending} error={detail.error}>
                    {step && (
                        <>
                            <Descriptions
                                column={1}
                                items={[
                                    {key: 'status', label: 'Статус', children: <StatusTag status={step.status} />},
                                    {key: 'attempt', label: 'Попытка', children: step.attempt},
                                    {key: 'time', label: 'Длительность', children: formatDuration(step.durationMs)},
                                    {key: 'outcome', label: 'Результат действия', children: step.outcome ?? '—'},
                                ]}
                            />
                            {step.errorSummary && <Alert type="error" title={step.errorSummary} />}
                            <h3>Входные данные</h3>
                            <JsonPayloadView key={`step-input:${id}:${step.stateScope}:${step.stepId}`} sourceId={`step-input:${id}:${step.stateScope}:${step.stepId}`} value={step.inputJson ?? 'Не сохранены'} loadPage={range => panelGetStepPayload(encodeURIComponent(id), encodeURIComponent(step.stepId), {...range, stateScope: step.stateScope, field: 'input'})}/>
                            <h3>Результат</h3>
                            <JsonPayloadView key={`step-output:${id}:${step.stateScope}:${step.stepId}`} sourceId={`step-output:${id}:${step.stateScope}:${step.stepId}`} value={step.outputJson ?? 'Не сохранён'} loadPage={range => panelGetStepPayload(encodeURIComponent(id), encodeURIComponent(step.stepId), {...range, stateScope: step.stateScope, field: 'output'})}/>
                            <h3>Исполнитель</h3>
                            <JsonView value={step.presentation} />
                        </>
                    )}
                </DataState>
            </Drawer>
        </>
    );
}

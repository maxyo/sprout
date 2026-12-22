import {JsonPayloadView} from './JsonPayloadView';
import {panelGetToolPayload} from '../api/generated/panel';
import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {panelListToolCalls} from '../api/generated/panel';
import {Button, Card, Drawer, Table} from '../ui';
import {DataState, JsonView, StatusTag, formatDate, formatDuration} from './common';

type ToolCall = Awaited<ReturnType<typeof panelListToolCalls>>['items'][number];
type Filters = Pick<
    NonNullable<Parameters<typeof panelListToolCalls>[0]>,
    'sessionId' | 'conversationId' | 'workflowRunId' | 'agentRunId'
>;
export default function ToolCallHistory({filters}: {filters: Filters}) {
    const [page, setPage] = useState(1);
    const [selected, setSelected] = useState<ToolCall | null>(null);
    const calls = useQuery({
        queryKey: ['tool-calls', filters, page],
        queryFn: () => panelListToolCalls({...filters, limit: 30, offset: (page - 1) * 30}),
    });
    return (
        <>
            <Card>
                <DataState loading={calls.isPending} error={calls.error}>
                    <Table
                        rowKey="id"
                        dataSource={calls.data?.items ?? []}
                        size="small"
                        scroll={{x: 700}}
                        pagination={{
                            current: page,
                            pageSize: 30,
                            total: calls.data?.total ?? 0,
                            showSizeChanger: false,
                            onChange: setPage,
                        }}
                        columns={[
                            {
                                title: 'Инструмент',
                                dataIndex: 'toolName',
                                render: (name: string, row) => (
                                    <Button
                                        type="link"
                                        style={{padding: 0}}
                                        onClick={() => {
                                            setSelected(row);
                                        }}
                                    >
                                        {name}
                                    </Button>
                                ),
                            },
                            {title: 'Агент', dataIndex: 'agentName'},
                            {
                                title: 'Статус',
                                dataIndex: 'status',
                                render: (status: string) => <StatusTag status={status} />,
                            },
                            {title: 'Время', dataIndex: 'createdAt', render: (value: string) => formatDate(value)},
                            {
                                title: 'Длительность',
                                dataIndex: 'durationMs',
                                render: (value: number | null) => formatDuration(value),
                            },
                            {title: 'Ошибка', dataIndex: 'errorCode'},
                        ]}
                    />
                </DataState>
                <p className="muted small">
                    Показаны сохранившиеся вызовы инструментов. Подробности могут быть сокращены; секреты скрыты.
                </p>
            </Card>
            <Drawer
                title={selected?.toolName}
                open={Boolean(selected)}
                onClose={() => {
                    setSelected(null);
                }}
                size="large"
            >
                {selected && (
                    <>
                        <StatusTag status={selected.status} />
                        <h3>Входные данные</h3>
                        <JsonPayloadView key={`tool-input:${selected.id}`} sourceId={`tool-input:${selected.id}`} value={selected.paramsJson ?? 'Не сохранены'} omitted={selected.paramsOmitted} loadPage={range => panelGetToolPayload(String(selected.id), {...range, field: 'params'})}/>
                        <h3>Результат</h3>
                        <JsonPayloadView key={`tool-output:${selected.id}`} sourceId={`tool-output:${selected.id}`} value={selected.responseJson ?? 'Не сохранён'} omitted={selected.responseOmitted} loadPage={range => panelGetToolPayload(String(selected.id), {...range, field: 'response'})}/>
                        {selected.errorMessage && (
                            <>
                                <h3>Ошибка</h3>
                                <JsonView value={selected.errorMessage} />
                            </>
                        )}
                    </>
                )}
            </Drawer>
        </>
    );
}

import {MemoryHistory} from '../components/MemoryHistory';
import {useParams, Link} from 'react-router-dom';
import {useQuery} from '@tanstack/react-query';
import {useState, type ReactNode} from 'react';
import {getPanelLlmSession, getPanelThread, listPanelLlmSessions, listPanelThreads} from '../api/generated/panel';
import {Card, Descriptions, Pagination, Select, Table, Tabs, Tag} from '../ui';
import {DataState, PageHeading, StatusTag, formatDate} from '../components/common';
import ToolCallHistory from '../components/ToolCallHistory';
import {UsageMetrics, useAnalyticsPeriod} from './AnalyticsPage';

export default function ConversationsPage({sessions = false}: {sessions?: boolean}): ReactNode {
    const {id} = useParams();
    const period = useAnalyticsPeriod();
    const [page, setPage] = useState(1);
    const [retained] = useState(() => {
        const end = Date.now();
        return {from: new Date(end - 365 * 86400000).toISOString(), to: new Date(end).toISOString()};
    });
    const params = {from: period.from, to: period.to, limit: 30, offset: (page - 1) * 30};
    const threads = useQuery({
        queryKey: ['threads', params],
        queryFn: () => listPanelThreads(params),
        enabled: !sessions && !id,
    });
    const sessionList = useQuery({
        queryKey: ['sessions', params],
        queryFn: () => listPanelLlmSessions(params),
        enabled: sessions && !id,
    });
    const thread = useQuery({
        queryKey: ['thread', id, page],
        queryFn: () =>
            getPanelThread(encodeURIComponent(id ?? ''), {...retained, limit: 100, offset: (page - 1) * 100}),
        enabled: !sessions && Boolean(id),
    });
    const session = useQuery({
        queryKey: ['session-detail', id, page],
        queryFn: () =>
            getPanelLlmSession(encodeURIComponent(id ?? ''), {...retained, limit: 100, offset: (page - 1) * 100}),
        enabled: sessions && Boolean(id),
    });
    const detail = sessions ? session : thread;
    return (
        <>
            <PageHeading
                eyebrow="Разговоры"
                title={
                    id ? (sessions ? 'Сессия агента' : 'История треда') : sessions ? 'Сессии агентов' : 'Треды команды'
                }
                description="История взаимодействий, связанные вызовы и потребление моделей."
                actions={
                    !id && (
                        <Select
                            aria-label="Период"
                            value={period.days}
                            onChange={(value) => {
                                period.setDays(value);
                                setPage(1);
                            }}
                            options={['7', '30', '90', '365'].map((value) => ({value, label: `${value} дней`}))}
                        />
                    )
                }
            />
            {id ? (
                <DataState loading={detail.isPending} error={detail.error}>
                    {detail.data && (
                        <>
                            <UsageMetrics usage={detail.data.usage} />
                            <Card>
                                <Descriptions
                                    column={2}
                                    items={
                                        sessions && session.data
                                            ? [
                                                  {key: 'id', label: 'Сессия', children: id},
                                                  {key: 'model', label: 'Модель', children: session.data.session.model},
                                                  {key: 'agent', label: 'Агент', children: session.data.session.agent},
                                                  {
                                                      key: 'user',
                                                      label: 'Пользователь',
                                                      children: session.data.session.userId,
                                                  },
                                                  {
                                                      key: 'parent',
                                                      label: 'Родитель',
                                                      children: session.data.session.parentId ? (
                                                          <Link
                                                              to={`/sessions/${encodeURIComponent(session.data.session.parentId)}`}
                                                          >
                                                              {session.data.session.parentId}
                                                          </Link>
                                                      ) : (
                                                          '—'
                                                      ),
                                                  },
                                              ]
                                            : [
                                                  {key: 'id', label: 'Тред', children: id},
                                                  {
                                                      key: 'channel',
                                                      label: 'Канал',
                                                      children: thread.data?.thread.channel,
                                                  },
                                              ]
                                    }
                                />
                            </Card>
                            <div style={{marginTop: 20}}>
                                {detail.data.messages.map((message) => (
                                    <article id={`message-${message.id}`} key={message.id} className="activity-message">
                                        <div className="activity-message-header">
                                            <span>
                                                {message.role} · {message.userId ?? 'Sprout'}
                                            </span>
                                            <span>{formatDate(message.createdAt)}</span>
                                        </div>
                                        <div
                                            style={{
                                                whiteSpace: 'pre-wrap',
                                                overflowWrap: 'anywhere',
                                                fontSize: 13,
                                                lineHeight: 1.8,
                                            }}
                                        >
                                            {message.text}
                                        </div>
                                        {message.truncated && <p className="muted small">Сообщение сокращено</p>}
                                        {message.errorCode && <Tag color="error">{message.errorCode}</Tag>}
                                        {message.errorMessage && <p className="small">{message.errorMessage}</p>}
                                    </article>
                                ))}
                                {!detail.data.messages.length && (
                                    <Card>
                                        <p className="muted">
                                            Содержимое истории отсутствует или уже удалено по сроку хранения. Учтённое
                                            потребление сохранено.
                                        </p>
                                    </Card>
                                )}
                            </div>
                            <Pagination
                                current={page}
                                pageSize={100}
                                total={detail.data.total}
                                onChange={setPage}
                                showSizeChanger={false}
                                hideOnSinglePage
                            />
                            <Tabs style={{marginTop: 24}} items={[
                                {key: 'tools', label: 'Вызовы инструментов', children: <ToolCallHistory filters={sessions ? {sessionId: id} : {conversationId: id}}/>},
                                ...(!sessions ? [{key: 'memory', label: 'Память', children: <MemoryHistory key={id} conversationKey={id} initialTeamId={thread.data?.thread.teamIds?.[0]} messageIds={detail.data.messages.filter(message => message.role === 'user').map(message => message.id)}/>}]: []),
                            ]}/>
                        </>
                    )}
                </DataState>
            ) : sessions ? (
                <DataState loading={sessionList.isPending} error={sessionList.error}>
                    <Card>
                        <Table
                            rowKey="id"
                            pagination={{
                                current: page,
                                pageSize: 30,
                                total: sessionList.data?.total ?? 0,
                                showSizeChanger: false,
                                onChange: setPage,
                            }}
                            dataSource={sessionList.data?.items ?? []}
                            scroll={{x: 850}}
                            columns={[
                                {
                                    title: 'Сессия',
                                    dataIndex: 'id',
                                    render: (value: string) => (
                                        <Link to={`/sessions/${encodeURIComponent(value)}`} className="mono">
                                            {value.slice(0, 22)}…
                                        </Link>
                                    ),
                                },
                                {title: 'Агент', dataIndex: 'agent'},
                                {title: 'Модель', dataIndex: 'model'},
                                {title: 'Тип', dataIndex: 'usage'},
                                {
                                    title: 'Создана',
                                    dataIndex: 'createdAt',
                                    render: (value: string) => formatDate(value),
                                },
                                {
                                    title: 'История',
                                    dataIndex: 'available',
                                    render: (value: boolean) => <Tag>{value ? 'Доступна' : 'Очищена'}</Tag>,
                                },
                            ]}
                        />
                    </Card>
                </DataState>
            ) : (
                <DataState loading={threads.isPending} error={threads.error}>
                    <Card>
                        <Table
                            rowKey="id"
                            pagination={{
                                current: page,
                                pageSize: 30,
                                total: threads.data?.total ?? 0,
                                showSizeChanger: false,
                                onChange: setPage,
                            }}
                            dataSource={threads.data?.items ?? []}
                            scroll={{x: 750}}
                            columns={[
                                {
                                    title: 'Тред',
                                    dataIndex: 'threadId',
                                    render: (value: string | null, row) => (
                                        <Link to={`/conversations/${encodeURIComponent(row.id)}`}>
                                            {value ?? row.channelId}
                                        </Link>
                                    ),
                                },
                                {title: 'Канал', dataIndex: 'channel', render: (value: string) => <Tag>{value}</Tag>},
                                {title: 'Ходы', dataIndex: 'turns'},
                                {title: 'Участники', dataIndex: 'users'},
                                {
                                    title: 'Ошибки',
                                    dataIndex: 'failures',
                                    render: (value: number) => (value ? <StatusTag status="failed" /> : '—'),
                                },
                                {
                                    title: 'Последняя активность',
                                    dataIndex: 'lastSeenAt',
                                    render: (value: string) => formatDate(value),
                                },
                            ]}
                        />
                    </Card>
                </DataState>
            )}
        </>
    );
}

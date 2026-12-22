import {lazy, Suspense, useEffect, useMemo, useState} from 'react';
import {Link, useBlocker, useNavigate, useParams, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {createStore, useStore} from 'zustand';
import {temporal} from 'zundo';
import {
    CheckCircleOutlined,
    CloudUploadOutlined,
    PlusOutlined,
    RedoOutlined,
    SaveOutlined,
    UndoOutlined,
} from '@ant-design/icons';
import {
    activateManagedWorkflowVersion,
    createWorkflowDraft,
    getWorkflowDraft,
    listManagedWorkflowVersions,
    listWorkflowDrafts,
    panelListTeams,
    publishManagedWorkflow,
    updateWorkflowDraft,
    validateWorkflowDraft,
} from '../api/generated/panel';
import {Alert, Button, Card, Drawer, Form, Input, Modal, Popconfirm, Select, Skeleton, Table, Tabs, Tag} from '../ui';
import {DataState, JsonView, PageHeading, formatDate} from '../components/common';
import WorkflowGraph from '../components/WorkflowGraph';
import {
    addWorkflowStep,
    newWorkflowYaml,
    readWorkflowDocument,
    setWorkflowDependency,
    updateWorkflowStep,
    workflowStepYaml,
    removeWorkflowStep,
} from '../editor/workflow-document';
import {usePanelSession} from '../App';

const GitPublishPanel = lazy(() => import('../components/GitPublishPanel'));
const YamlEditor = lazy(() => import('../editor/YamlEditor'));
type Draft = Awaited<ReturnType<typeof getWorkflowDraft>>;
export default function EditorPage() {
    const {id} = useParams();
    const draft = useQuery({
        queryKey: ['draft', id],
        queryFn: () => getWorkflowDraft(id ?? ''),
        enabled: Boolean(id),
        refetchOnWindowFocus: false,
    });
    if (id)
        return (
            <DataState loading={draft.isPending} error={draft.error}>
                {draft.data && <EditorWorkspace key={id} initialDraft={draft.data} />}
            </DataState>
        );
    return <EditorWorkspace key="list" />;
}
function EditorWorkspace({initialDraft}: {initialDraft?: Draft}) {
    const {id} = useParams();
    const session = usePanelSession();
    const navigate = useNavigate();
    const client = useQueryClient();
    const [search, setSearch] = useSearchParams();
    const [teamId, setTeamId] = useState(session.user.teamId);
    const [creating, setCreating] = useState(search.get('create') === '1');
    const teams = useQuery({queryKey: ['teams'], queryFn: () => panelListTeams()});
    const drafts = useQuery({queryKey: ['drafts', teamId], queryFn: () => listWorkflowDrafts({teamId}), enabled: !id});
    const draft = useQuery({
        queryKey: ['draft', id],
        queryFn: () => getWorkflowDraft(id ?? ''),
        enabled: Boolean(id),
        refetchOnWindowFocus: false,
    });
    const versions = useQuery({
        queryKey: ['versions', id],
        queryFn: () => listManagedWorkflowVersions(id ?? ''),
        enabled: Boolean(id),
    });
    const [documentStore] = useState(() =>
        createStore<{yaml: string; setYaml: (yaml: string) => void}>()(
            temporal(
                (set) => ({
                    yaml: initialDraft?.yaml ?? '',
                    setYaml: (yaml) => {
                        set({yaml});
                    },
                }),
                {partialize: (state) => ({yaml: state.yaml}), limit: 100},
            ),
        ),
    );
    const {yaml, setYaml} = useStore(documentStore);
    const history = useStore(documentStore.temporal);
    const [name, setName] = useState(initialDraft?.name ?? '');
    const [baseRevision, setBaseRevision] = useState(initialDraft?.revision ?? 0);
    const [savedYaml, setSavedYaml] = useState(initialDraft?.yaml ?? '');
    const [selected, setSelected] = useState<string>();
    const [stepText, setStepText] = useState('');
    const [adding, setAdding] = useState(false);
    const [localError, setLocalError] = useState<string | null>(null);
    const dirty = yaml !== savedYaml || name !== draft.data?.name;
    const blocker = useBlocker(
        ({currentLocation, nextLocation}) => dirty && Boolean(id) && currentLocation.pathname !== nextLocation.pathname,
    );
    useEffect(() => {
        const guard = (event: BeforeUnloadEvent): void => {
            if (dirty && id) {
                event.preventDefault();
            }
        };
        window.addEventListener('beforeunload', guard);
        return () => {
            window.removeEventListener('beforeunload', guard);
        };
    }, [dirty, id]);
    const document = useMemo(() => {
        try {
            return {value: readWorkflowDocument(yaml), error: null};
        } catch (error) {
            return {value: null, error: error instanceof Error ? error.message : 'Ошибка YAML'};
        }
    }, [yaml]);
    const createDraft = useMutation({
        mutationFn: (values: {name: string}) =>
            createWorkflowDraft({
                teamId,
                name: values.name,
                yaml: newWorkflowYaml.replace('name: new-workflow', `name: ${values.name}`),
                origin: {type: 'managed'},
            }),
        onSuccess: (result) => {
            setCreating(false);
            void navigate(`/workflows/drafts/${result.id}`);
        },
    });
    const save = useMutation({
        mutationFn: () => updateWorkflowDraft(id ?? '', {expectedRevision: baseRevision, name, yaml}),
        onSuccess: async (result) => {
            setBaseRevision(result.revision);
            setSavedYaml(result.yaml);
            client.setQueryData(['draft', id], result);
            await client.invalidateQueries({queryKey: ['drafts']});
        },
    });
    const validate = useMutation({
        mutationFn: async () => {
            if (dirty) await save.mutateAsync();
            return validateWorkflowDraft(id ?? '');
        },
    });
    const publish = useMutation({
        mutationFn: async () => {
            const saved = dirty ? await save.mutateAsync() : null;
            const result = await publishManagedWorkflow(id ?? '', {expectedRevision: saved?.revision ?? baseRevision});
            return result;
        },
        onSuccess: async () => {
            const fresh = await getWorkflowDraft(id ?? '');
            client.setQueryData(['draft', id], fresh);
            setBaseRevision(fresh.revision);
            await client.invalidateQueries({queryKey: ['versions', id]});
            await client.invalidateQueries({queryKey: ['workflows']});
        },
    });
    const activate = useMutation({
        mutationFn: (version: number) =>
            activateManagedWorkflowVersion(id ?? '', version, {expectedRevision: baseRevision}),
        onSuccess: async () => {
            const fresh = await getWorkflowDraft(id ?? '');
            client.setQueryData(['draft', id], fresh);
            setBaseRevision(fresh.revision);
            await client.invalidateQueries({queryKey: ['versions', id]});
            await client.invalidateQueries({queryKey: ['workflows']});
        },
    });
    const change = (operation: () => string): void => {
        try {
            setYaml(operation());
            setLocalError(null);
            validate.reset();
        } catch (error) {
            setLocalError(error instanceof Error ? error.message : 'Ошибка изменения');
        }
    };
    if (!id)
        return (
            <>
                <PageHeading
                    eyebrow="Workflow / Редактор"
                    title="Черновики и публикации"
                    description="Изменяйте процессы команды, проверяйте граф и выпускайте версии с возможностью отката."
                    actions={
                        <Button
                            type="primary"
                            icon={<PlusOutlined />}
                            onClick={() => {
                                setCreating(true);
                            }}
                        >
                            Создать workflow
                        </Button>
                    }
                />
                <Card>
                    <div className="section-head">
                        <Select
                            aria-label="Команда черновиков"
                            value={teamId}
                            onChange={setTeamId}
                            options={teams.data?.items.map((team) => ({value: team.teamId, label: team.name}))}
                            style={{minWidth: 220}}
                        />
                    </div>
                    <DataState loading={drafts.isPending} error={drafts.error}>
                        <Table
                            rowKey="id"
                            dataSource={drafts.data?.items ?? []}
                            columns={[
                                {
                                    title: 'Название',
                                    dataIndex: 'name',
                                    render: (value: string, row) => (
                                        <Link to={`/workflows/drafts/${row.id}`}>{value}</Link>
                                    ),
                                },
                                {
                                    title: 'Источник',
                                    render: (_, row) => (
                                        <Tag>{row.origin?.type === 'managed' ? 'Локальный' : 'Пакет / Git'}</Tag>
                                    ),
                                },
                                {title: 'Редакция', dataIndex: 'revision'},
                                {
                                    title: 'Опубликованная версия',
                                    dataIndex: 'publishedVersion',
                                    render: (value: number | null) => value ?? '—',
                                },
                                {
                                    title: 'Изменён',
                                    dataIndex: 'updatedAt',
                                    render: (value: string) => formatDate(value),
                                },
                            ]}
                        />
                    </DataState>
                </Card>
                <Modal
                    title="Новый workflow"
                    open={creating}
                    footer={null}
                    onCancel={() => {
                        setCreating(false);
                    }}
                >
                    <Form
                        layout="vertical"
                        onFinish={(values: {name: string}) => {
                            createDraft.mutate(values);
                        }}
                    >
                        <Form.Item
                            name="name"
                            label="Название"
                            rules={[
                                {required: true},
                                {pattern: /^[a-z][a-z0-9-]*$/u, message: 'Строчные латинские буквы, цифры и дефисы'},
                            ]}
                        >
                            <Input placeholder="team-daily-review" />
                        </Form.Item>
                        <Button type="primary" htmlType="submit" loading={createDraft.isPending}>
                            Создать черновик
                        </Button>
                    </Form>
                    {createDraft.error && <Alert type="error" title={createDraft.error.message} />}
                </Modal>
            </>
        );
    return (
        <>
            <PageHeading
                eyebrow="Workflow / Редактор"
                title={draft.data?.name ?? 'Черновик'}
                description={
                    draft.data
                        ? `${draft.data.teamId} · редакция ${baseRevision} · ${dirty ? 'есть несохранённые изменения' : 'сохранено'}`
                        : undefined
                }
                actions={
                    <>
                        <Button
                            icon={<UndoOutlined />}
                            aria-label="Отменить изменение"
                            disabled={!history.pastStates.length}
                            onClick={() => {
                                history.undo();
                            }}
                        />
                        <Button
                            icon={<RedoOutlined />}
                            aria-label="Повторить изменение"
                            disabled={!history.futureStates.length}
                            onClick={() => {
                                history.redo();
                            }}
                        />
                        <Button
                            icon={<SaveOutlined aria-hidden="true" />}
                            loading={save.isPending}
                            disabled={!dirty}
                            onClick={() => {
                                save.mutate();
                            }}
                        >
                            Сохранить
                        </Button>
                        <Button
                            icon={<CheckCircleOutlined />}
                            loading={validate.isPending}
                            onClick={() => {
                                validate.mutate();
                            }}
                        >
                            Проверить
                        </Button>
                        {draft.data?.origin?.type === 'managed' && (
                            <Popconfirm
                                title="Опубликовать новую версию?"
                                description="Версия сохранит определения и станет активной для команды."
                                onConfirm={async () => {
                                    await publish.mutateAsync();
                                }}
                            >
                                <Button type="primary" icon={<CloudUploadOutlined />} loading={publish.isPending}>
                                    Опубликовать
                                </Button>
                            </Popconfirm>
                        )}
                    </>
                }
            />
            <DataState loading={draft.isPending} error={draft.error}>
                {draft.data && (
                    <>
                        <div className="section-head">
                            <Input
                                aria-label="Название workflow"
                                value={name}
                                onChange={(event) => {
                                    setName(event.target.value);
                                }}
                                style={{maxWidth: 320}}
                            />
                            <Tag>
                                {draft.data.origin?.type === 'managed' ? 'Локальный workflow' : 'Пакетный workflow'}
                            </Tag>
                        </div>
                        {[
                            localError,
                            save.error?.message,
                            validate.error?.message,
                            publish.error?.message,
                            activate.error?.message,
                        ]
                            .filter(Boolean)
                            .map((error) => (
                                <Alert key={error} type="error" title={error} style={{marginBottom: 12}} />
                            ))}
                        {validate.data && (
                            <Alert
                                type={validate.data.valid ? 'success' : 'error'}
                                title={validate.data.valid ? 'Проверка пройдена' : 'Найдены ошибки'}
                                description={validate.data.errors
                                    .map((error) => `${error.path}: ${error.message}`)
                                    .join('\n')}
                                style={{marginBottom: 12}}
                            />
                        )}
                        <Tabs
                            activeKey={search.get('tab') ?? 'graph'}
                            onChange={(tab) => {
                                setSearch({tab});
                            }}
                            items={[
                                {
                                    key: 'graph',
                                    label: 'Граф',
                                    children: (
                                        <Card styles={{body: {padding: 0}}}>
                                            <div className="editor-toolbar">
                                                <span className="small muted">
                                                    Соедините шаги, чтобы добавить зависимость after. Двойной щелчок по
                                                    ребру удаляет её.
                                                </span>
                                                <Button
                                                    icon={<PlusOutlined />}
                                                    onClick={() => {
                                                        setAdding(true);
                                                    }}
                                                >
                                                    Добавить шаг
                                                </Button>
                                            </div>
                                            {document.value ? (
                                                <div className="workflow-graph">
                                                    <WorkflowGraph
                                                        steps={document.value.steps}
                                                        selectedId={selected}
                                                        onSelect={(stepId) => {
                                                            setSelected(stepId);
                                                            setStepText(workflowStepYaml(yaml, stepId));
                                                        }}
                                                        onConnect={(source, target) => {
                                                            change(() => setWorkflowDependency(yaml, source, target));
                                                        }}
                                                        onRemoveDependency={(source, target) => {
                                                            change(() =>
                                                                setWorkflowDependency(yaml, source, target, true),
                                                            );
                                                        }}
                                                    />
                                                </div>
                                            ) : (
                                                <Alert
                                                    type="error"
                                                    title="Исправьте YAML, чтобы открыть граф"
                                                    description={document.error}
                                                />
                                            )}
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'yaml',
                                    label: 'YAML',
                                    children: (
                                        <Card styles={{body: {padding: 0}}}>
                                            <Suspense fallback={<Skeleton active />}>
                                                <YamlEditor
                                                    value={yaml}
                                                    onChange={(value) => {
                                                        setYaml(value);
                                                        validate.reset();
                                                    }}
                                                />
                                            </Suspense>
                                        </Card>
                                    ),
                                },
                                {
                                    key: 'versions',
                                    label: 'Версии',
                                    children: (
                                        <Card>
                                            <Table
                                                rowKey={(row) => String(row.ref.version)}
                                                dataSource={versions.data?.items ?? []}
                                                columns={[
                                                    {
                                                        title: 'Версия',
                                                        render: (_, row) => (
                                                            <span>
                                                                v{row.ref.version}{' '}
                                                                {row.active && <Tag color="success">Активна</Tag>}
                                                            </span>
                                                        ),
                                                    },
                                                    {
                                                        title: 'Создана',
                                                        dataIndex: 'createdAt',
                                                        render: (value: string) => formatDate(value),
                                                    },
                                                    {title: 'Автор', dataIndex: 'createdBy'},
                                                    {
                                                        title: 'Доступность',
                                                        render: (_, row) =>
                                                            row.available ? (
                                                                <Link
                                                                    to={`/workflows/catalog/${encodeURIComponent(row.executionName)}`}
                                                                >
                                                                    Открыть →
                                                                </Link>
                                                            ) : (
                                                                row.unavailableReason
                                                            ),
                                                    },
                                                    {
                                                        title: '',
                                                        render: (_, row) => (
                                                            <Popconfirm
                                                                title={`Активировать версию ${row.ref.version}?`}
                                                                onConfirm={async () => {
                                                                    await activate.mutateAsync(row.ref.version);
                                                                }}
                                                            >
                                                                <Button
                                                                    disabled={row.active || !row.available || dirty}
                                                                    loading={activate.isPending}
                                                                >
                                                                    Активировать
                                                                </Button>
                                                            </Popconfirm>
                                                        ),
                                                    },
                                                ]}
                                            />
                                        </Card>
                                    ),
                                },
                                ...(draft.data.origin?.type === 'package'
                                    ? [
                                          {
                                              key: 'git',
                                              label: 'Публикация в GitLab',
                                              children: (
                                                  <>
                                                      <Alert
                                                          type="info"
                                                          title={
                                                              dirty
                                                                  ? 'Перед публикацией сохраните изменения черновика.'
                                                                  : 'Публикация создаёт ветку и merge request. Изменения вступят в силу после деплоя.'
                                                          }
                                                          style={{marginBottom: 16}}
                                                      />
                                                      {!dirty && (
                                                          <Suspense fallback={<Skeleton active />}>
                                                              <GitPublishPanel draftId={id} />
                                                          </Suspense>
                                                      )}
                                                  </>
                                              ),
                                          },
                                      ]
                                    : []),
                                {
                                    key: 'validation',
                                    label: 'Компиляция',
                                    children: (
                                        <Card>
                                            {validate.data ? (
                                                <JsonView value={validate.data.graph} />
                                            ) : (
                                                <p className="muted">
                                                    Нажмите «Проверить», чтобы увидеть результат серверной компиляции.
                                                </p>
                                            )}
                                        </Card>
                                    ),
                                },
                            ]}
                        />
                    </>
                )}
            </DataState>
            <Modal
                title="Есть несохранённые изменения"
                open={blocker.state === 'blocked'}
                okText="Уйти без сохранения"
                cancelText="Остаться"
                onOk={() => {
                    if (blocker.state === 'blocked') blocker.proceed();
                }}
                onCancel={() => {
                    if (blocker.state === 'blocked') blocker.reset();
                }}
            >
                <p>При переходе изменения текущего черновика будут потеряны.</p>
            </Modal>
            <Drawer
                title={selected ?? 'Шаг'}
                open={Boolean(selected)}
                onClose={() => {
                    setSelected(undefined);
                }}
                size="large"
            >
                <p className="muted">Поля шага сохраняются в исходном YAML. После изменения проверьте весь workflow.</p>
                <Suspense fallback={<Skeleton active />}>
                    <YamlEditor value={stepText} onChange={setStepText} height={440} />
                </Suspense>
                <Popconfirm
                    title="Удалить шаг?"
                    description="Проверьте оставшиеся ссылки на шаг перед публикацией."
                    onConfirm={() => {
                        if (selected) {
                            change(() => removeWorkflowStep(yaml, selected));
                            setSelected(undefined);
                        }
                    }}
                >
                    <Button danger style={{marginRight: 12}}>
                        Удалить шаг
                    </Button>
                </Popconfirm>
                <Button
                    type="primary"
                    onClick={() => {
                        if (selected) change(() => updateWorkflowStep(yaml, selected, stepText));
                    }}
                >
                    Применить к графу
                </Button>
                {localError && <Alert type="error" title={localError} />}
            </Drawer>
            <Modal
                title="Добавить шаг"
                open={adding}
                onCancel={() => {
                    setAdding(false);
                }}
                footer={null}
            >
                <Form
                    layout="vertical"
                    onFinish={(values: {id: string; kind: string}) => {
                        change(() => addWorkflowStep(yaml, values.id, values.kind));
                        setAdding(false);
                    }}
                >
                    <Form.Item name="id" label="Идентификатор" rules={[{required: true}]}>
                        <Input />
                    </Form.Item>
                    <Form.Item name="kind" label="Тип" initialValue="value">
                        <Select
                            options={[
                                {value: 'value', label: 'Значение'},
                                {value: 'code', label: 'JavaScript'},
                                {value: 'agent', label: 'Агент'},
                                {value: 'tool', label: 'Инструмент'},
                                {value: 'workflow', label: 'Вложенный workflow'},
                            ]}
                        />
                    </Form.Item>
                    <Button type="primary" htmlType="submit">
                        Добавить
                    </Button>
                </Form>
            </Modal>
        </>
    );
}

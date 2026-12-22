import {useRef} from 'react';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {BranchesOutlined, ReloadOutlined} from '@ant-design/icons';
import {getWorkflowDraft, getWorkflowSource, panelGetGitMapping, panelSaveGitMapping, panelListConnections, panelListGitPublications, panelPublishGitDraft, panelReconcileGitPublication} from '../api/generated/panel';
import {Alert, Button, Card, Collapse, Form, Input, Select, Space, Table, Tag} from '../ui';
import {DataState, formatDate} from './common';
import {usePanelSession} from '../App';

type MappingInput = Parameters<typeof panelSaveGitMapping>[1];
type PublishInput = Pick<Parameters<typeof panelPublishGitDraft>[1], 'title' | 'description'>;

export function GitPublishPanel({draftId}: {draftId: string}) {
    const cache = useQueryClient(); const session = usePanelSession();
    const request = useRef<{context: string; key: string} | null>(null);
    const draft = useQuery({queryKey: ['git-draft', draftId], queryFn: () => getWorkflowDraft(draftId)});
    const workflowName = draft.data?.origin?.type === 'package' ? draft.data.origin.workflowName : undefined;
    const source = useQuery({queryKey: ['git-source', workflowName], queryFn: () => getWorkflowSource({name: workflowName ?? ''}), enabled: Boolean(workflowName)});
    const packageName = source.data?.packageName;
    const mapping = useQuery({queryKey: ['git-mapping', packageName], queryFn: () => panelGetGitMapping(encodeURIComponent(packageName ?? '')), enabled: Boolean(packageName)});
    const connections = useQuery({queryKey: ['connections'], queryFn: () => panelListConnections()});
    const history = useQuery({queryKey: ['git-publications', draftId], queryFn: () => panelListGitPublications(draftId), refetchInterval: query => query.state.data?.items.some(item => ['validating', 'commit_pending', 'mr_pending'].includes(item.status)) ? 5000 : false});
    const save = useMutation({mutationFn: (values: Omit<MappingInput, 'expectedRevision'>) => panelSaveGitMapping(encodeURIComponent(packageName ?? ''), {...values, expectedRevision: mapping.data?.mapping?.revision ?? 0}), onSuccess: () => {void cache.invalidateQueries({queryKey: ['git-mapping', packageName]});}});
    const publish = useMutation({mutationFn: async (values: PublishInput) => {
        const fresh = await getWorkflowDraft(draftId);
        const revision = mapping.data?.mapping?.revision ?? 0;
        const context = `${draftId}:${fresh.revision}:${revision}`;
        if (request.current?.context !== context) request.current = {context, key: crypto.randomUUID()};
        return panelPublishGitDraft(draftId, {...values, description: values.description ?? '', expectedRevision: fresh.revision, mappingRevision: revision, idempotencyKey: request.current.key});
    }, onSuccess: () => {void cache.invalidateQueries({queryKey: ['git-publications', draftId]}); void cache.invalidateQueries({queryKey: ['git-draft', draftId]});}});
    const reconcile = useMutation({mutationFn: (id: string) => panelReconcileGitPublication(id), onSuccess: () => {void cache.invalidateQueries({queryKey: ['git-publications', draftId]});}});
    const configured = mapping.data?.mapping;
    const error = save.error ?? publish.error ?? reconcile.error;
    if (draft.data && draft.data.origin?.type !== 'package') return null;
    return <div className="git-publication-panel"><Alert type="info" showIcon title="Публикация в GitLab" description="Сохраните черновик в редакторе. Sprout проверит полный каталог с точными установленными зависимостями, создаст отдельную ветку и merge request. Изменения попадут в работающий Sprout после обычного review и обновления пакета."/>
        <DataState loading={source.isPending || mapping.isPending} error={source.error ?? mapping.error}>
            <Collapse defaultActiveKey={configured ? [] : ['mapping']} style={{marginTop: 16}} items={[{key: 'mapping', label: configured ? `Источник: ${configured.repository} · ${configured.baseRef}` : 'Настроить источник пакета', children:
                <Form key={`${packageName ?? ''}:${configured?.revision ?? 0}`} layout="vertical" initialValues={configured ?? {baseRef: 'main', packageDirectory: '', repository: '', sourceCommit: ''}} onFinish={(values: Omit<MappingInput, 'expectedRevision'>) => {save.mutate(values);}}>
                    <Alert type="warning" title="Исходная ревизия должна совпадать с установленным пакетом" description="Укажите полный SHA текущей основной ветки. YAML, агенты и зависимости пакета должны совпадать с установленной версией; при расхождении сначала обновите пакет. Архивы со ссылками или размером более 128 MiB не поддерживаются." style={{marginBottom: 16}}/>
                    <Form.Item name="connectionRef" label="Подключение GitLab" rules={[{required: true}]}><Select loading={connections.isPending} options={connections.data?.items.filter(item => item.provider === 'gitlab' && item.state === 'enabled').map(item => ({value: item.ref, label: `${item.alias} · ${item.scope}`}))} placeholder="Ваше или доступное подключение команды"/></Form.Item>
                    <Form.Item name="repository" label="Репозиторий" rules={[{required: true}]}><Input placeholder="group/repository"/></Form.Item>
                    <Form.Item name="baseRef" label="Основная ветка" rules={[{required: true}]}><Input placeholder="main"/></Form.Item>
                    <Form.Item name="packageDirectory" label="Каталог пакета в репозитории" extra="Оставьте пустым, если package.json пакета находится в корне."><Input placeholder="packages/my-workflows"/></Form.Item>
                    <Form.Item name="sourceCommit" label="Исходный коммит" rules={[{required: true}, {pattern: /^[a-f0-9]{40,64}$/u, message: 'Укажите полный SHA коммита.'}]}><Input placeholder="Полный SHA текущей основной ветки"/></Form.Item>
                    <Button htmlType="submit" loading={save.isPending} type="primary">Сохранить источник</Button>
                </Form>}]} />
            <Card title="Создать merge request" style={{marginTop: 16}}><Form layout="vertical" initialValues={{title: `Update ${workflowName ?? 'workflow'}`, description: ''}} onFinish={(values: PublishInput) => {publish.mutate(values);}}>
                <Form.Item name="title" label="Название" rules={[{required: true, max: 200}]}><Input/></Form.Item>
                <Form.Item name="description" label="Описание изменения"><Input.TextArea rows={3} maxLength={10000}/></Form.Item>
                <Space wrap><Button htmlType="submit" type="primary" icon={<BranchesOutlined/>} disabled={!configured} loading={publish.isPending}>Проверить и создать MR</Button><span className="small muted">Публикуется последняя сохранённая версия черновика.</span></Space>
            </Form>{publish.data && <Alert style={{marginTop: 16}} type={publish.data.status === 'published' ? 'success' : publish.data.status === 'failed' || publish.data.status === 'recovery_required' ? 'error' : 'warning'} title={publish.data.status === 'published' ? 'Merge request создан' : publish.data.error ?? 'Результат сохранён в журнале публикации'} description={publish.data.mergeRequestUrl ? <a href={publish.data.mergeRequestUrl} target="_blank" rel="noreferrer">Открыть merge request →</a> : undefined}/>}</Card>
        </DataState>
        {error && <Alert type="error" title={error.message} style={{marginTop: 16}}/>}
        <Card title="Журнал публикаций" style={{marginTop: 16}} extra={<Button icon={<ReloadOutlined/>} onClick={() => {void history.refetch();}}>Обновить</Button>}><DataState loading={history.isPending} error={history.error}><Table rowKey="id" size="small" pagination={false} scroll={{x: 750}} dataSource={history.data?.items ?? []} columns={[
            {title: 'Создана', dataIndex: 'createdAt', render: (value: string) => formatDate(value)},
            {title: 'Версия', dataIndex: 'draftRevision'},
            {title: 'Статус', dataIndex: 'status', render: (value: string) => <Tag color={value === 'published' ? 'green' : value === 'failed' || value === 'recovery_required' ? 'red' : 'gold'}>{value}</Tag>},
            {title: 'Результат', render: (_, row) => row.mergeRequestUrl ? <a href={row.mergeRequestUrl} target="_blank" rel="noreferrer">Открыть MR →</a> : <span className="small">{row.error ?? row.branch}</span>},
            {title: '', render: (_, row) => ['validating', 'validated', 'commit_pending', 'committed', 'mr_pending'].includes(row.status) ? <Button size="small" disabled={row.actorUserId !== session.user.userId} loading={reconcile.isPending && reconcile.variables === row.id} onClick={() => {reconcile.mutate(row.id);}}>Сверить с GitLab</Button> : null},
        ]}/></DataState></Card>
    </div>;
}

export default GitPublishPanel;

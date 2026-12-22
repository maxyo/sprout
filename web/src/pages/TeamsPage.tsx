import {useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import type {RJSFSchema} from '@rjsf/utils';
import {z} from 'zod';
import {usePanelSession} from '../App';
import {panelCreateTeam, panelGetTeam, panelListTeamMembers, panelListTeams, panelUpdateTeam, panelUpdateTeamMember} from '../api/generated/panel';
import {PanelCreateTeamBody, PanelUpdateTeamBody} from '../api/generated/models';
import {PanelApiError} from '../api/transport';
import {Alert, Button, Card, Form, Input, Modal, Popconfirm, Select, Space, Table, Tabs, Tag} from '../ui';
import {DataState, PageHeading} from '../components/common';
import {SchemaForm} from '../components/SchemaForm';

type Team = Awaited<ReturnType<typeof panelGetTeam>>;
type Member = Awaited<ReturnType<typeof panelListTeamMembers>>['items'][number];
type Role = Member['role'];
const roleLabels: Record<Role, string> = {admin: 'Администратор', owner: 'Владелец', user: 'Участник'};
const settingsSchema = describeSchema(z.toJSONSchema(PanelUpdateTeamBody.omit({expectedRevision: true}), {target: 'draft-7'}) as RJSFSchema);
const createSchema = describeSchema(z.toJSONSchema(PanelCreateTeamBody, {target: 'draft-7'}) as RJSFSchema);

export default function TeamsPage() {
    const session = usePanelSession();
    const client = useQueryClient();
    const [search, setSearch] = useSearchParams();
    const [creating, setCreating] = useState(false);
    const teams = useQuery({queryKey: ['teams'], queryFn: () => panelListTeams()});
    const teamId = search.get('team') ?? session.user.teamId;
    const team = useQuery({queryKey: ['team', teamId], queryFn: () => panelGetTeam(encodeURIComponent(teamId)), enabled: Boolean(teamId)});
    const canManage = session.user.role === 'admin' || (session.user.role === 'owner' && teamId === session.user.teamId);
    const create = useMutation({
        mutationFn: (values: Record<string, unknown>) => panelCreateTeam(PanelCreateTeamBody.parse(values)),
        onSuccess: async (created) => { await client.invalidateQueries({queryKey: ['teams']}); setCreating(false); setSearch({team: created.teamId}); },
    });
    return <>
        <PageHeading title="Команды" description="Настройки команды, участники и подключения." actions={<Space>
            <Select aria-label="Команда" value={teamId} style={{minWidth: 220}} options={teams.data?.items.map((item) => ({value: item.teamId, label: item.name}))} onChange={(value: string) => {setSearch({team: value});}}/>
            {session.user.role === 'admin' && <Button type="primary" onClick={() => {create.reset(); setCreating(true);}}>Создать команду</Button>}
        </Space>}/>
        <DataState loading={team.isPending || teams.isPending} error={team.error ?? teams.error}>
            {team.data && <Tabs defaultActiveKey="settings" items={[
                {key: 'settings', label: 'Настройки', children: <TeamSettings key={`${teamId}:${team.data.revision}`} team={team.data} canManage={canManage}/>},
                {key: 'members', label: 'Участники', children: <TeamMembers key={teamId} teamId={teamId} canManage={canManage} teams={teams.data?.items ?? []}/>},
                {key: 'connections', label: 'Подключения', children: <Card><p>Командные подключения доступны агентам согласно их разрешениям. Личные подключения участников сохраняются отдельно.</p><Link to={`/connections?team=${encodeURIComponent(teamId)}`}>Открыть подключения команды</Link></Card>},
            ]}/>}
        </DataState>
        <Modal title="Новая команда" open={creating} onCancel={() => {setCreating(false);}} footer={null} width={900} destroyOnHidden>
            {create.error && <MutationError error={create.error}/>}
            <SchemaForm schema={createSchema} initialData={{settings: {prompt: null, language: null, modulePolicies: [], credentialAliases: []}}} onSubmit={(values) => {create.mutate(values);}} loading={create.isPending} submitLabel="Создать команду"/>
        </Modal>
    </>;
}

function TeamSettings({team, canManage}: {team: Team; canManage: boolean}) {
    const client = useQueryClient();
    const save = useMutation({
        mutationFn: (values: Record<string, unknown>) => panelUpdateTeam(encodeURIComponent(team.teamId), PanelUpdateTeamBody.parse({...values, expectedRevision: team.revision})),
        onSuccess: async () => {await Promise.all([client.invalidateQueries({queryKey: ['team', team.teamId]}), client.invalidateQueries({queryKey: ['teams']})]);},
    });
    return <Card title={team.name} extra={<Tag>Версия {team.revision}</Tag>}>
        {!canManage && <Alert type="info" showIcon title="Изменять настройки может владелец команды или администратор."/>}
        {save.error && <MutationError error={save.error} onReload={() => {void client.invalidateQueries({queryKey: ['team', team.teamId]});}}/>}
        {canManage ? <SchemaForm schema={settingsSchema} initialData={{name: team.name, settings: team.settings}} onSubmit={(values) => {save.mutate(values);}} loading={save.isPending}/>
            : <><p><strong>Язык:</strong> {team.settings.language ?? 'По умолчанию'}</p><p><strong>Контекст команды:</strong></p><pre style={{whiteSpace: 'pre-wrap'}}>{team.settings.prompt ?? 'Не задан'}</pre><p>Политик модулей: {team.settings.modulePolicies?.length ?? 0}. Селекторов подключений: {team.settings.credentialAliases?.length ?? 0}.</p></>}
    </Card>;
}

function TeamMembers({teamId, canManage, teams}: {teamId: string; canManage: boolean; teams: Team[]}) {
    const session = usePanelSession();
    const client = useQueryClient();
    const [editing, setEditing] = useState<Member | 'new' | null>(null);
    const [form] = Form.useForm<{userId: string; role: Role; teamId: string}>();
    const members = useQuery({queryKey: ['team-members', teamId], queryFn: () => panelListTeamMembers(encodeURIComponent(teamId))});
    const mutate = useMutation({
        mutationFn: ({userId, role, destination, active, expectedRevision}: {userId: string; role: Role; destination: string; active: boolean; expectedRevision: number}) => panelUpdateTeamMember(encodeURIComponent(destination), encodeURIComponent(userId), {role, active, expectedRevision}),
        onSuccess: async () => {setEditing(null); await client.invalidateQueries({queryKey: ['team-members']});},
    });
    const open = (member: Member | 'new') => {
        mutate.reset(); setEditing(member);
        form.setFieldsValue(member === 'new' ? {userId: '', role: 'user', teamId} : {userId: member.userId, role: member.role, teamId: member.teamId});
    };
    const canEdit = (member: Member) => canManage && member.userId !== session.user.userId && (session.user.role === 'admin' || member.role === 'user');
    return <Card title="Участники" extra={canManage && <Button onClick={() => {open('new');}}>Добавить участника</Button>}>
        {mutate.error && editing === null && <MutationError error={mutate.error} onReload={() => {void members.refetch();}}/>}
        <DataState loading={members.isPending} error={members.error}>
            <Table<Member> rowKey="userId" dataSource={members.data?.items ?? []} pagination={{pageSize: 20}} columns={[
                {title: 'Участник', dataIndex: 'name', render: (name: string | null, member) => <><div>{name ?? member.userId}</div><small>{member.userId}</small></>},
                {title: 'Роль', dataIndex: 'role', render: (role: Role) => roleLabels[role]},
                {title: 'Доступ', dataIndex: 'active', render: (active: boolean) => <Tag color={active ? 'green' : 'default'}>{active ? 'Активен' : 'Отозван'}</Tag>},
                {title: 'Действия', render: (_, member) => canEdit(member) ? <Space wrap>
                    {session.user.role === 'admin' && <Button size="small" onClick={() => {open(member);}}>Роль и команда</Button>}
                    <Popconfirm title={member.active ? 'Отозвать доступ участника? История сохранится.' : 'Восстановить доступ участника?'} onConfirm={() => {mutate.mutate({userId: member.userId, role: member.role, destination: member.teamId, active: !member.active, expectedRevision: member.revision});}} okText={member.active ? 'Отозвать' : 'Восстановить'} cancelText="Отмена">
                        <Button size="small" danger={member.active} loading={mutate.isPending}>{member.active ? 'Исключить' : 'Восстановить'}</Button>
                    </Popconfirm>
                </Space> : null},
            ]}/>
        </DataState>
        <Modal title={editing === 'new' ? 'Добавить участника' : 'Изменить участника'} open={editing !== null} onCancel={() => {setEditing(null);}} footer={null} destroyOnHidden>
            <p>Slack: U… · Telegram: telegram:&lt;ID&gt;. Для переноса существующего пользователя откройте его текущую команду.</p>
            {mutate.error && <MutationError error={mutate.error} onReload={() => {void members.refetch(); setEditing(null);}}/>}
            <Form form={form} layout="vertical" onFinish={(values) => {mutate.mutate({userId: values.userId.trim(), role: values.role, destination: values.teamId, active: editing === 'new' || editing === null ? true : editing.active, expectedRevision: editing === 'new' || editing === null ? 0 : editing.revision});}}>
                <Form.Item name="userId" label="ID участника" rules={[{required: true, whitespace: true}]}><Input disabled={editing !== 'new'}/></Form.Item>
                <Form.Item name="role" label="Роль" rules={[{required: true}]}><Select disabled={session.user.role !== 'admin'} options={(session.user.role === 'admin' ? ['user', 'owner', 'admin'] as const : ['user'] as const).map((role) => ({value: role, label: roleLabels[role]}))}/></Form.Item>
                <Form.Item name="teamId" label="Команда" rules={[{required: true}]}><Select disabled={session.user.role !== 'admin'} options={teams.map((team) => ({value: team.teamId, label: team.name}))}/></Form.Item>
                <Button type="primary" htmlType="submit" loading={mutate.isPending}>Сохранить</Button>
            </Form>
        </Modal>
    </Card>;
}

function MutationError({error, onReload}: {error: Error; onReload?: () => void}) {
    const conflict = error instanceof PanelApiError && error.status === 409;
    return <Alert type="error" showIcon title={conflict ? 'Данные изменились. Обновите их перед сохранением.' : error.message} action={conflict && onReload ? <Button onClick={onReload}>Обновить данные</Button> : undefined}/>;
}

function describeSchema(schema: RJSFSchema): RJSFSchema {
    const titles: Record<string, string> = {
        teamId: 'ID команды', name: 'Название', settings: 'Настройки', prompt: 'Контекст команды', language: 'Язык',
        modulePolicies: 'Политики модулей', id: 'ID модуля', kind: 'Тип модуля', enabled: 'Включён', capabilities: 'Разрешения операций',
        permissions: 'Права', credentials: 'Credentials', resources: 'Ресурсы', approvals: 'Подтверждения', allowApprovalBypass: 'Разрешить обход подтверждения политикой',
        credentialAliases: 'Селекторы credentials', alias: 'Псевдоним', provider: 'Провайдер', ownerUserId: 'ID владельца credentials', scopes: 'Области доступа',
        allowedUsers: 'Разрешённые участники', allowedWorkflows: 'Разрешённые workflow', fallback: 'При отсутствии подключения',
        allowedSources: 'Разрешённые источники', deniedSources: 'Запрещённые источники', allowedAliases: 'Разрешённые псевдонимы', deniedAliases: 'Запрещённые псевдонимы',
        allowedScopes: 'Разрешённые области', deniedScopes: 'Запрещённые области', allowedResources: 'Разрешённые ресурсы', deniedResources: 'Запрещённые ресурсы', allowPrivateNetwork: 'Разрешить частную сеть',
    };
    const properties = schema.properties && Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, typeof value === 'boolean' ? value : {...describeSchema(value), title: titles[key] ?? key}]));
    const items = schema.items && !Array.isArray(schema.items) && typeof schema.items !== 'boolean' ? describeSchema(schema.items) : schema.items;
    return {...schema, ...(properties ? {properties} : {}), ...(items ? {items} : {})};
}

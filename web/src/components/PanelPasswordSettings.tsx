import {useState} from 'react';
import {useQuery, useQueryClient} from '@tanstack/react-query';
import {LockOutlined, ReloadOutlined, SafetyCertificateOutlined} from '@ant-design/icons';
import {panelGetPasswordSettings, panelSetPassword} from '../api/generated/panel';
import {PanelSetPasswordBody} from '../api/generated/models';
import {Alert, Button, Card, Descriptions, Form, Input, Space, Tag} from '../ui';
import {DataState} from './common';
import {usePanelSession} from '../App';

export function PanelPasswordSettings() {
    const settings = useQuery({queryKey: ['panel-password-settings'], queryFn: () => panelGetPasswordSettings(), staleTime: 0, refetchInterval: 30000});
    return <DataState loading={settings.isPending} error={settings.error}>{settings.data && <PasswordSettingsForm settings={settings.data}/>}</DataState>;
}

function PasswordSettingsForm({settings}: {settings: Awaited<ReturnType<typeof panelGetPasswordSettings>>}) {
    const session = usePanelSession();
    const client = useQueryClient();
    const [form] = Form.useForm();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [saved, setSaved] = useState(false);
    const canEdit = settings.configured || settings.canInitialize;
    const submit = async (values: Record<string, unknown>): Promise<void> => {
        const parsed = PanelSetPasswordBody.safeParse({username: typeof values.username === 'string' ? values.username.trim().toLowerCase() : values.username,
            password: values.password, ...(settings.configured ? {currentPassword: values.currentPassword} : {})});
        form.setFieldsValue({password: '', currentPassword: '', confirmation: ''});
        setSaved(false);
        setError(null);
        if (!parsed.success) {setError('Проверьте логин и пароль: пароль должен содержать от 12 до 256 символов.'); return;}
        setPending(true);
        try {
            await panelSetPassword(parsed.data);
            setSaved(true);
            await Promise.all([client.invalidateQueries({queryKey: ['panel-password-settings']}), client.invalidateQueries({queryKey: ['browser-sessions']})]);
        } catch (cause) {setError(cause instanceof Error ? cause.message : 'Не удалось сохранить пароль.');}
        finally {setPending(false);}
    };
    return <Card style={{maxWidth: 820}} title={<Space><LockOutlined aria-hidden/><span>Вход по паролю</span></Space>} extra={<Tag color={settings.configured ? 'green' : 'default'}>{settings.configured ? 'Включён' : 'Не настроен'}</Tag>}>
        <Descriptions column={1} size="small" items={[{key: 'user', label: 'Учётная запись', children: session.user.name ?? session.user.userId}, {key: 'login', label: 'Логин', children: settings.username ?? 'Ещё не задан'}]}/>
        <p className="muted">Пароль и одноразовая ссылка открывают вашу существующую учётную запись Sprout. Ссылка из бота продолжит работать после настройки пароля.</p>
        {!canEdit && <Alert type="info" showIcon title="Для первого пароля войдите по новой ссылке" description={<>Отправьте <code>$panel</code> в Slack или <code>/panel</code> в Telegram в личном сообщении боту. Откройте новую ссылку и настройте пароль в течение 5 минут.</>} action={<Button icon={<ReloadOutlined aria-hidden/>} onClick={() => {void client.invalidateQueries({queryKey: ['panel-password-settings']});}}>Проверить</Button>}/>}
        {canEdit && <Form form={form} name="panel-password-settings" layout="vertical" requiredMark={false} initialValues={{username: settings.username ?? ''}} onValuesChange={() => {setSaved(false);}} onFinish={(values: Record<string, unknown>) => {void submit(values);}} style={{marginTop: 24}}>
            <Form.Item name="username" label="Логин для входа" extra="От 3 до 64 символов: латинские буквы, цифры, точка, _, @ и дефис." rules={[{required: true, message: 'Укажите логин.'}]}>
                <Input autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={64} disabled={pending}/>
            </Form.Item>
            {settings.configured && <Form.Item name="currentPassword" label="Текущий пароль" rules={[{required: true, message: 'Введите текущий пароль.'}]}>
                <Input.Password autoComplete="current-password" maxLength={256} disabled={pending}/>
            </Form.Item>}
            <Form.Item name="password" label="Новый пароль" extra="От 12 до 256 символов. Можно использовать длинную парольную фразу." rules={[{required: true, message: 'Введите новый пароль.'}, {min: 12, message: 'Используйте не менее 12 символов.'}, {max: 256}]}>
                <Input.Password autoComplete="new-password" maxLength={256} disabled={pending}/>
            </Form.Item>
            <Form.Item name="confirmation" label="Повторите новый пароль" dependencies={['password']} rules={[{required: true, message: 'Повторите новый пароль.'}, {validator: (_rule, value: unknown) => value === (form.getFieldValue('password') as unknown) ? Promise.resolve() : Promise.reject(new Error('Пароли не совпадают.'))}]}>
                <Input.Password autoComplete="new-password" maxLength={256} disabled={pending}/>
            </Form.Item>
            <div className="coverage-note"><SafetyCertificateOutlined aria-hidden/> После сохранения остальные входы в панель будут завершены. Этот браузер останется авторизован.</div>
            {error && <Alert type="error" showIcon title="Не удалось сохранить пароль" description={error} style={{marginBottom: 16}}/>}
            <Space wrap><Button type="primary" htmlType="submit" loading={pending} aria-busy={pending} aria-label={settings.configured ? 'Обновить пароль' : 'Настроить пароль'}>{settings.configured ? 'Обновить пароль' : 'Настроить пароль'}</Button>{saved && <span role="status" style={{color: 'var(--sprout-green)'}}>Пароль сохранён</span>}</Space>
        </Form>}
    </Card>;
}

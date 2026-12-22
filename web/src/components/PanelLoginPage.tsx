import {useState, type ReactNode} from 'react';
import {LockOutlined, LoginOutlined, UserOutlined} from '@ant-design/icons';
import {panelPasswordLogin} from '../api/generated/panel';
import {PanelPasswordLoginBody} from '../api/generated/models';
import {PanelApiError} from '../api/transport';
import {Alert, Button, Divider, Form, Input, useColorScheme} from '../ui';
import './PanelLoginPage.css';

type Session = Awaited<ReturnType<typeof panelPasswordLogin>>;

export function PanelLoginPage({brand, error, onAuthenticated}: {brand: ReactNode; error: Error | null; onAuthenticated: (session: Session) => void}) {
    const {scheme} = useColorScheme();
    const [form] = Form.useForm();
    const [pending, setPending] = useState(false);
    const [loginError, setLoginError] = useState<string | null>(null);
    const authenticate = async (values: Record<string, unknown>): Promise<void> => {
        const parsed = PanelPasswordLoginBody.safeParse({...values, username: typeof values.username === 'string' ? values.username.trim().toLowerCase() : values.username});
        form.setFieldsValue({password: ''});
        if (!parsed.success) {setLoginError('Проверьте логин и пароль.'); return;}
        setPending(true);
        setLoginError(null);
        try {onAuthenticated(await panelPasswordLogin(parsed.data));}
        catch (cause) {setLoginError(cause instanceof Error ? cause.message : 'Не удалось войти. Повторите попытку.');}
        finally {setPending(false);}
    };
    const initialError = error instanceof PanelApiError && error.status === 401 ? null : error?.message;
    return <div data-scheme={scheme} className="login-shell password-login-shell">
        <main className="login-card password-login-card">
            <div className="password-login-brand">{brand}<div className="password-login-wordmark"><span>sprout<span className="password-login-console"> console</span></span><span className="password-login-eyebrow">Рабочее пространство команды</span></div></div>
            <h1>Добро пожаловать<br/>в Sprout</h1>
            <p className="password-login-intro">Процессы, знания и агенты вашей команды — в одном месте.</p>
            <Form form={form} name="panel-password-login" layout="vertical" requiredMark={false} onFinish={(values: Record<string, unknown>) => {void authenticate(values);}}>
                <Form.Item name="username" label="Логин" rules={[{required: true, message: 'Укажите логин.'}]}>
                    <Input autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={64} size="large" prefix={<UserOutlined aria-hidden/>} placeholder="Ваш логин" disabled={pending}/>
                </Form.Item>
                <Form.Item name="password" label="Пароль" rules={[{required: true, message: 'Укажите пароль.'}]}>
                    <Input.Password autoComplete="current-password" maxLength={256} size="large" prefix={<LockOutlined aria-hidden/>} placeholder="Ваш пароль" disabled={pending}/>
                </Form.Item>
                {(loginError ?? initialError) && <Alert type="error" showIcon title="Не удалось войти" description={loginError ?? initialError} className="password-login-error"/>}
                <Button type="primary" htmlType="submit" size="large" block loading={pending} aria-busy={pending} aria-label="Войти в панель" icon={<LoginOutlined aria-hidden/>}>Войти в панель</Button>
            </Form>
            <Divider plain>или по ссылке из бота</Divider>
            <p className="password-login-bot-hint">Отправьте команду в личном сообщении боту:</p>
            <div className="password-login-bots">
                <div className="login-command"><span>Slack</span><code>$panel</code></div>
                <div className="login-command"><span>Telegram</span><code>/panel</code></div>
            </div>
            <p className="password-login-footnote">Для администраторов · одноразовая ссылка действует 5 минут.<br/>Пароль и ссылка открывают одну учётную запись.</p>
        </main>
    </div>;
}

import {createContext, lazy, Suspense, useContext, useEffect, useState} from 'react';
import type {ReactNode} from 'react';
import {Navigate, NavLink, Route, Routes, useLocation} from 'react-router-dom';
import {useQuery, useQueryClient} from '@tanstack/react-query';
import {motion} from 'motion/react';
import {
    ApartmentOutlined,
    BarChartOutlined,
    BellOutlined,
    BranchesOutlined,
    ClockCircleOutlined,
    CommentOutlined,
    DatabaseOutlined,
    HomeOutlined,
    LinkOutlined,
    LogoutOutlined,
    MenuOutlined,
    MoonOutlined,
    PlayCircleOutlined,
    SettingOutlined,
    SunOutlined,
    TeamOutlined,
    ThunderboltOutlined,
} from '@ant-design/icons';
import {Avatar, Button, Result, Skeleton, Tooltip, useColorScheme} from './ui';
import {panelExchangeLogin, panelGetSession, panelLogout} from './api/generated/panel';
import {setPanelCsrfToken} from './api/transport';
import {BrandLogo} from './components/BrandLogo';
import {PanelLoginPage} from './components/PanelLoginPage';
import './panel.css';

const TeamsPage = lazy(() => import('./pages/TeamsPage'));
const ConnectionsPage = lazy(() => import('./pages/ConnectionsPage'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage'));
const WorkflowsPage = lazy(() => import('./pages/WorkflowsPage'));
const RunsPage = lazy(() => import('./pages/RunsPage'));
const OperationsPage = lazy(() => import('./pages/OperationsPage'));
const ConversationsPage = lazy(() => import('./pages/ConversationsPage'));
const MemoryPage = lazy(() => import('./pages/MemoryPage'));
const EditorPage = lazy(() => import('./pages/EditorPage'));
type Session = Awaited<ReturnType<typeof panelGetSession>>;
const SessionContext = createContext<Session | null>(null);
export function usePanelSession(): Session {
    const value = useContext(SessionContext);
    if (!value) throw new Error('Panel session required');
    return value;
}
let exchange: Promise<Session> | null = null;
async function authenticate(): Promise<Session> {
    const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
    if (token && !exchange) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
        exchange = panelExchangeLogin({token});
    }
    try {
        const session = exchange ? await exchange : await panelGetSession();
        setPanelCsrfToken(session.csrfToken);
        return session;
    } finally {exchange = null;}
}
const navigation = [
    {label: '', items: [['/', 'Обзор', HomeOutlined]]},
    {
        label: 'Workflow',
        items: [
            ['/workflows', 'Каталог', ApartmentOutlined],
            ['/workflows/runs', 'Запуски', PlayCircleOutlined],
            ['/workflows/approvals', 'Ожидают решения', BellOutlined],
            ['/workflows/schedules', 'Расписания', ClockCircleOutlined],
            ['/workflows/drafts', 'Черновики и версии', BranchesOutlined],
        ],
    },
    {
        label: 'Аналитика',
        items: [
            ['/analytics/tokens', 'Токены и стоимость', ThunderboltOutlined],
            ['/analytics/execution', 'Выполнение и ошибки', BarChartOutlined],
            ['/analytics/agents', 'Агенты и модели', ApartmentOutlined],
            ['/analytics/memory', 'Фоновые операции', DatabaseOutlined],
        ],
    },
    {
        label: 'Рабочее пространство',
        items: [
            ['/memory', 'Память', DatabaseOutlined],
            ['/users', 'Пользователи и команды', TeamOutlined],
            ['/conversations', 'Треды', CommentOutlined],
            ['/sessions', 'Сессии агентов', BranchesOutlined],
            ['/connections', 'Подключения', LinkOutlined],
            ['/settings', 'Настройки', SettingOutlined],
        ],
    },
] as const;

export function App(): ReactNode {
    const {scheme, setScheme} = useColorScheme();
    const client = useQueryClient();
    const location = useLocation();
    const [open, setOpen] = useState(false);
    const session = useQuery({queryKey: ['panel-session'], queryFn: authenticate, retry: false, staleTime: 60000});
    useEffect(() => {
        const expired = (): void => {
            setPanelCsrfToken(null);
            void client.invalidateQueries({queryKey: ['panel-session']});
        };
        window.addEventListener('sprout:session-expired', expired);
        return () => {
            window.removeEventListener('sprout:session-expired', expired);
        };
    }, [client]);
    if (session.isPending)
        return (
            <div data-scheme={scheme} className="login-shell">
                <div className="login-card">
                    <BrandLogo size={72} />
                    <Skeleton active />
                </div>
            </div>
        );
    if (!session.data)
        return (
            <PanelLoginPage brand={<BrandLogo size={72} decorative/>} error={session.error} onAuthenticated={authenticated => {
                setPanelCsrfToken(authenticated.csrfToken);
                client.removeQueries({predicate: query => query.queryKey[0] !== 'panel-session'});
                client.setQueryData(['panel-session'], authenticated);
            }}/>
        );
    const label =
        [...navigation.flatMap((group) => [...group.items])]
            .reverse()
            .find(([path]) => (path === '/' ? location.pathname === '/' : location.pathname.startsWith(path)))?.[1] ??
        'Sprout';
    const logout = async (): Promise<void> => {
        try {
            await panelLogout();
        } catch {
            await client.invalidateQueries({queryKey: ['panel-session']});
            return;
        }
        setPanelCsrfToken(null);
        client.clear();
        window.location.assign('/panel/');
    };
    return (
        <SessionContext.Provider value={session.data}>
            <div data-scheme={scheme} className="panel-shell">
                <aside id="panel-sidebar" className={`sidebar${open ? ' open' : ''}`}>
                    <NavLink to="/" className="brand">
                        <BrandLogo decorative />
                        <span>
                            sprout<span className="brand-tag"> console</span>
                        </span>
                    </NavLink>
                    <nav className="sidebar-nav" aria-label="Основная навигация">
                        {navigation.map((group) => (
                            <div key={group.label}>
                                {group.label && <div className="nav-group">{group.label}</div>}
                                {group.items.map(([path, title, Icon]) => (
                                    <NavLink
                                        key={path}
                                        to={path}
                                        end={path === '/' || path === '/workflows'}
                                        className={({isActive}) => `nav-link${isActive ? ' active' : ''}`}
                                        onClick={() => {
                                            setOpen(false);
                                        }}
                                    >
                                        <Icon aria-hidden="true" />
                                        <span>{title}</span>
                                    </NavLink>
                                ))}
                            </div>
                        ))}
                    </nav>
                    <div className="sidebar-footer">
                        <div className="profile-line">
                            <Avatar style={{background: 'var(--sprout-soft)', color: 'var(--sprout-green)'}}>
                                {(session.data.user.name ?? 'A').slice(0, 1)}
                            </Avatar>
                            <div>
                                <div className="profile-name">{session.data.user.name ?? session.data.user.userId}</div>
                                <div className="profile-role">{{admin: 'Администратор', owner: 'Владелец команды', user: 'Участник'}[session.data.user.role]} · {session.data.user.teamId}</div>
                            </div>
                        </div>
                    </div>
                </aside>
                <div className="main-shell">
                    <header className="topbar">
                        <div className="topbar-left">
                            <Button
                                className="mobile-menu-button"
                                type="text"
                                icon={<MenuOutlined />}
                                aria-label="Меню"
                                aria-controls="panel-sidebar"
                                aria-expanded={open}
                                onClick={() => {
                                    setOpen(!open);
                                }}
                            />
                            <span className="topbar-label">Рабочее пространство /</span>
                            <span className="small">{label}</span>
                        </div>
                        <div className="topbar-right">
                            <span className="topbar-label">
                                <span className="system-dot" />
                                Подключено к Sprout
                            </span>
                            <Tooltip title="Сменить тему">
                                <Button
                                    type="text"
                                    icon={scheme === 'dark' ? <SunOutlined /> : <MoonOutlined />}
                                    aria-label="Сменить тему"
                                    onClick={() => {
                                        setScheme(scheme === 'dark' ? 'light' : 'dark');
                                    }}
                                />
                            </Tooltip>
                            <Button
                                type="text"
                                icon={<LogoutOutlined />}
                                aria-label="Выйти"
                                onClick={() => {
                                    void logout();
                                }}
                            />
                        </div>
                    </header>
                    <main className="page-content">
                        <motion.div
                            key={location.pathname}
                            initial={{opacity: 0, y: 6}}
                            animate={{opacity: 1, y: 0}}
                            transition={{duration: 0.16}}
                        >
                            <Suspense fallback={<Skeleton active paragraph={{rows: 12}} />}>
                                <Routes>
                                    <Route path="/login" element={<Navigate to="/" replace />} />
                                    <Route path="/" element={<AnalyticsPage overview />} />
                                    <Route path="/analytics/:section" element={<AnalyticsPage />} />
                                    <Route path="/users/:id" element={<AnalyticsPage user />} />
                                    <Route path="/workflows" element={<WorkflowsPage />} />
                                    <Route path="/workflows/catalog/:name/*" element={<WorkflowsPage />} />
                                    <Route path="/workflows/runs" element={<RunsPage />} />
                                    <Route path="/workflows/runs/:id" element={<RunsPage />} />
                                    <Route
                                        path="/workflows/approvals"
                                        element={<OperationsPage section="approvals" />}
                                    />
                                    <Route
                                        path="/workflows/schedules"
                                        element={<OperationsPage section="schedules" />}
                                    />
                                    <Route path="/workflows/drafts" element={<EditorPage />} />
                                    <Route path="/workflows/drafts/:id" element={<EditorPage />} />
                                    <Route path="/users" element={<TeamsPage />} />
                                    <Route path="/teams" element={<TeamsPage />} />
                                    <Route path="/connections" element={<ConnectionsPage />} />
                                    <Route path="/connections/personal" element={<OperationsPage section="connections" />} />
                                    <Route path="/settings" element={<OperationsPage section="settings" />} />
                                    <Route path="/memory" element={<MemoryPage />} />
                                    <Route path="/conversations" element={<ConversationsPage />} />
                                    <Route path="/conversations/:id" element={<ConversationsPage />} />
                                    <Route path="/sessions" element={<ConversationsPage sessions />} />
                                    <Route path="/sessions/:id" element={<ConversationsPage sessions />} />
                                    <Route path="*" element={<Result status="404" title="Страница не найдена" />} />
                                </Routes>
                            </Suspense>
                        </motion.div>
                    </main>
                </div>
            </div>
        </SessionContext.Provider>
    );
}

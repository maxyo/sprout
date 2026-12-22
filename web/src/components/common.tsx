import type {ReactNode} from 'react';
import {Link} from 'react-router-dom';
import {ArrowDownOutlined, ArrowUpOutlined, DownloadOutlined} from '@ant-design/icons';
import {Alert, Button, Card, Empty, Skeleton, Tag, Tooltip} from '../ui';

export function formatNumber(value: number | null | undefined): string {
    return value == null
        ? '—'
        : new Intl.NumberFormat('ru-RU', {
              maximumFractionDigits: 1,
              notation: Math.abs(value) >= 10000 ? 'compact' : 'standard',
          }).format(value);
}

export function formatDate(value: string | null | undefined): string {
    if (!value) return '—';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime())
        ? value
        : new Intl.DateTimeFormat('ru-RU', {dateStyle: 'short', timeStyle: 'short'}).format(parsed);
}

export function formatDuration(ms: number | null | undefined): string {
    if (ms == null) return '—';
    if (ms < 1000) return `${String(Math.round(ms))} мс`;
    if (ms < 60000) return `${String(Math.round(ms / 1000))} с`;
    return `${String(Math.floor(ms / 60000))} мин ${String(Math.round((ms % 60000) / 1000))} с`;
}

export function formatMoney(value: number | null | undefined): string {
    return value == null
        ? '—'
        : new Intl.NumberFormat('en-US', {
              style: 'currency',
              currency: 'USD',
              minimumFractionDigits: 2,
              maximumFractionDigits: 4,
          }).format(value);
}

const STATUSES: Partial<Record<string, {label: string; color: string}>> = {
    queued: {label: 'В очереди', color: 'default'},
    running: {label: 'Выполняется', color: 'processing'},
    completed: {label: 'Завершён', color: 'success'},
    succeeded: {label: 'Успешно', color: 'success'},
    success: {label: 'Успешно', color: 'success'},
    failed: {label: 'Ошибка', color: 'error'},
    waiting: {label: 'Ожидает ответа', color: 'warning'},
    cancelled: {label: 'Отменён', color: 'default'},
    canceled: {label: 'Отменён', color: 'default'},
    recovery_required: {label: 'Требует проверки', color: 'error'},
    active: {label: 'Активен', color: 'success'},
    paused: {label: 'Приостановлен', color: 'warning'},
    disabled: {label: 'Отключён', color: 'default'},
    pending: {label: 'Ожидает решения', color: 'warning'},
    published: {label: 'Опубликован', color: 'success'},
    draft: {label: 'Черновик', color: 'default'},
};

export function StatusTag({status}: {status: string}): ReactNode {
    const item = STATUSES[status];
    return (
        <Tag color={item?.color ?? 'default'} className="status-tag">
            <span className="status-dot" />
            {item?.label ?? status}
        </Tag>
    );
}

export function PageHeading({
    eyebrow,
    title,
    description,
    actions,
}: {
    eyebrow?: string;
    title: string;
    description?: string;
    actions?: ReactNode;
}): ReactNode {
    return (
        <div className="page-heading">
            <div>
                {eyebrow && <div className="eyebrow">{eyebrow}</div>}
                <h1>{title}</h1>
                {description && <p>{description}</p>}
            </div>
            <div className="page-actions">{actions}</div>
        </div>
    );
}

export function MetricCard({
    label,
    value,
    hint,
    icon,
    trend,
}: {
    label: string;
    value: ReactNode;
    hint?: string;
    icon?: ReactNode;
    trend?: number;
}): ReactNode {
    return (
        <Card className="metric-card">
            <div className="metric-label">
                {label}
                <span>{icon}</span>
            </div>
            <div className="metric-value">{value}</div>
            <div className="metric-hint">
                {trend !== undefined && (
                    <span className={trend >= 0 ? 'trend-up' : 'trend-down'}>
                        {trend >= 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
                        {Math.abs(trend)}%{' '}
                    </span>
                )}
                {hint ?? 'За выбранный период'}
            </div>
        </Card>
    );
}

export function DataState({
    loading,
    error,
    children,
    empty,
}: {
    loading: boolean;
    error?: unknown;
    children: ReactNode;
    empty?: boolean;
}): ReactNode {
    if (loading)
        return (
            <Card>
                <Skeleton active paragraph={{rows: 6}} />
            </Card>
        );
    if (error)
        return (
            <Alert
                type="error"
                showIcon
                title="Не удалось загрузить данные"
                description={error instanceof Error ? error.message : 'Попробуйте обновить страницу.'}
            />
        );
    if (empty)
        return (
            <Card>
                <Empty description="Данных за выбранный период пока нет" />
            </Card>
        );
    return children;
}

export function JsonView({value}: {value: unknown}): ReactNode {
    return <pre className="json-view">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}

export function TokenValue({
    value,
    cached,
    href,
}: {
    value: number | null | undefined;
    cached?: number | null;
    href?: string;
}): ReactNode {
    const text = <span className="tabular token-value">{formatNumber(value)}</span>;
    return (
        <Tooltip
            title={
                cached != null
                    ? `Из них кешированные входные: ${formatNumber(cached)}`
                    : 'Известное потребление токенов'
            }
        >
            {href ? <Link to={href}>{text}</Link> : text}
        </Tooltip>
    );
}

export function CsvButton({rows, name}: {rows: readonly Record<string, unknown>[]; name: string}): ReactNode {
    const download = (): void => {
        const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
        const cell = (value: unknown): string => {
            const raw =
                typeof value === 'object' && value !== null
                    ? JSON.stringify(value)
                    : typeof value === 'string'
                      ? value
                      : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
                        ? String(value)
                        : '';
            const safe = /^[=+\-@\t\r]/u.test(raw) ? `'${raw}` : raw;
            return `"${safe.replaceAll('"', '""')}"`;
        };
        const csv = [
            columns.map(cell).join(','),
            ...rows.map((row) => columns.map((key) => cell(row[key])).join(',')),
        ].join('\r\n');
        const url = URL.createObjectURL(new Blob(['\uFEFF', csv], {type: 'text/csv;charset=utf-8'}));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${name}.csv`;
        anchor.click();
        URL.revokeObjectURL(url);
    };
    return (
        <Button icon={<DownloadOutlined />} onClick={download} disabled={!rows.length}>
            CSV
        </Button>
    );
}

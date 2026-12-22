import type {z} from 'zod';

let csrfToken: string | null = null;

export function setPanelCsrfToken(value: string | null): void {
    csrfToken = value;
}

export function panelRequestOptions(): RequestInit {
    return {credentials: 'same-origin', headers: csrfToken ? {'x-panel-csrf': csrfToken} : {}};
}

export class PanelApiError extends Error {
    constructor(
        public readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = 'PanelApiError';
    }
}

export async function panelFetch<T>(url: string, options: RequestInit & {schema?: z.ZodType<T>}): Promise<T> {
    const {schema, ...init} = options;
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        headers: {...Object.fromEntries(new Headers(init.headers)), ...(csrfToken ? {'x-panel-csrf': csrfToken} : {})},
    });
    const errorOrData: unknown = await response.json().catch(() => null);
    if (!response.ok) {
        if (response.status === 401 && !url.includes('/auth/'))
            window.dispatchEvent(new Event('sprout:session-expired'));
        const error = errorOrData;
        const message =
            typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
                ? error.message
                : `Ошибка запроса (${String(response.status)})`;
        throw new PanelApiError(response.status, message);
    }
    if (!schema) throw new PanelApiError(response.status, 'Для ответа API отсутствует сгенерированная схема.');
    const parsed = schema.safeParse(errorOrData);
    if (!parsed.success)
        throw new PanelApiError(
            response.status,
            'Ответ сервера несовместим с панелью. Обновите страницу или проверьте версии сервиса и интерфейса.',
        );
    return parsed.data;
}

export function panelData<T>(request: Promise<T>): Promise<T> {
    return request;
}

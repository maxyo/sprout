export function toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function toJsonErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

export function errorType(error: unknown): string {
    if (error instanceof Error && error.name.trim().length > 0) return error.name;
    return typeof error;
}

export function isPeerDisconnectError(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const code = (error as {code?: unknown}).code;
    return code === 'EPIPE' || code === 'ECONNRESET';
}

export function extractErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    if (error && typeof error === 'object') {
        const obj = error as Record<string, unknown>;
        if (typeof obj.message === 'string') return obj.message;
        if (typeof obj.statusText === 'string') {
            const status = stringifyStatus(obj.status);
            return `${status} ${obj.statusText}`.trim();
        }
        try { return JSON.stringify(error); } catch {  }
    }
    return String(error);
}

export function describeError(error: unknown, depth = 0): string {
    if (depth > 5) return '<cause-chain-truncated>';
    if (error instanceof Error) {
        const parts: string[] = [error.message || error.name];
        const code = readCode(error);
        if (code) parts.push(`code=${code}`);
        const status = readStatus(error);
        if (status !== undefined) parts.push(`status=${status}`);
        const errno = readErrno(error);
        if (errno) parts.push(`errno=${errno}`);
        const inner = (error as {cause?: unknown}).cause;
        if (inner !== undefined && inner !== error) {
            parts.push(`cause: ${describeError(inner, depth + 1)}`);
        }
        return parts.join(' ');
    }
    if (typeof error === 'string') return error;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

function readCode(error: unknown): string | null {
    const code = (error as {code?: unknown}).code;
    return typeof code === 'string' || typeof code === 'number' ? String(code) : null;
}

function readStatus(error: unknown): number | string | undefined {
    const status = (error as {status?: unknown; statusCode?: unknown}).status
        ?? (error as {statusCode?: unknown}).statusCode;
    return typeof status === 'number' || typeof status === 'string' ? status : undefined;
}

function readErrno(error: unknown): string | null {
    const errno = (error as {errno?: unknown}).errno;
    return typeof errno === 'string' || typeof errno === 'number' ? String(errno) : null;
}

function stringifyStatus(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
}

import {Injectable, Logger} from '@nestjs/common';
import {REDACTED_VALUE} from '../mcp/tools/tool-redaction';
import {isRecord} from '../../shared/utils/unknown.utils';
import type {ModuleKind} from './module-management.types';

export type ModuleAuditAction = 'load' | 'validate' | 'registration' | 'enable' | 'disable' | 'error';

export type ModuleAuditRecord = {
    action: ModuleAuditAction;
    moduleId: string;
    kind?: ModuleKind;
    teamId?: string | null;
    capability?: string;
    status: 'ok' | 'denied' | 'error';
    message?: string;
    details?: unknown;
    createdAt: string;
};

export type ModuleAuditInput = Omit<ModuleAuditRecord, 'createdAt' | 'details'> & {
    details?: unknown;
};

const SENSITIVE_KEY_PATTERN =
    /(authorization|cookie|set-cookie|token|secret|password|api[-_]?key|access[-_]?key|credential|private[-_]?key|signature|auth[-_]?header)/i;

@Injectable()
export class ModuleAuditService {
    private readonly logger = new Logger(ModuleAuditService.name);

    record(input: ModuleAuditInput): void {
        const record: ModuleAuditRecord = {
            ...input,
            ...(input.message ? {message: redactAuditString(input.message)} : {}),
            ...(input.details === undefined ? {} : {details: redactModuleAudit(input.details)}),
            createdAt: new Date().toISOString(),
        };
        this.logger.log(JSON.stringify(record));
    }
}

export function redactModuleAudit(value: unknown): unknown {
    if (typeof value === 'string') return redactAuditString(value);
    if (Array.isArray(value)) return value.map((item) => redactModuleAudit(item));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED_VALUE : redactModuleAudit(nested);
    }
    return out;
}

export function redactAuditString(value: string): string {
    return value
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED_VALUE}`)
        .replace(/Basic\s+[A-Za-z0-9+/=-]{8,}/gi, `Basic ${REDACTED_VALUE}`)
        .replace(/(authorization|token|api[_-]?key|secret|password|credential)=([^&\s]+)/gi, `$1=${REDACTED_VALUE}`)
        .replace(
            /(["']?(?:authorization|cookie|set-cookie|token|secret|password|api[-_]?key|access[-_]?key|credential|private[-_]?key|signature|auth[-_]?header)["']?\s*[:=]\s*)(["']?)([^"',\s}]+)/gi,
            `$1$2${REDACTED_VALUE}`,
        )
        .replace(/(Authorization:\s*)([^\r\n]+)/gi, `$1${REDACTED_VALUE}`);
}

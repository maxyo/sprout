import {z} from 'zod';
import {redactWorkflowSensitiveString} from '../../features/workflows/runtime/workflow-redaction';
import {describeError} from '../../shared/utils/error-format';

const AUDIT_ERROR_CODE_MAX_LENGTH = 128;
const AUDIT_ERROR_MESSAGE_MAX_LENGTH = 2_048;

export const AuditErrorMetadataSchema = z.object({
    errorCode: z.string().min(1).max(AUDIT_ERROR_CODE_MAX_LENGTH),
    errorMessage: z.string().min(1).max(AUDIT_ERROR_MESSAGE_MAX_LENGTH),
    errorAt: z.date(),
}).strict();

export type AuditErrorMetadata = z.infer<typeof AuditErrorMetadataSchema>;

export function createAuditErrorMetadata(
    error: unknown,
    options: Readonly<{
        code?: string;
        message?: string;
        at?: Date;
        fallbackCode?: string;
        fallbackMessage?: string;
    }> = {},
): AuditErrorMetadata {
    return AuditErrorMetadataSchema.parse({
        errorCode: boundedErrorCode(
            options.code ?? errorCode(error),
            options.fallbackCode ?? 'operation_failed',
        ),
        errorMessage: boundedErrorMessage(
            options.message ?? errorDiagnostic(error),
            options.fallbackMessage ?? 'Operation failed.',
        ),
        errorAt: options.at ?? new Date(),
    });
}

function errorDiagnostic(error: unknown): string {
    return error === undefined || error === null ? '' : describeError(error);
}

function errorCode(error: unknown): string {
    if (error !== null && typeof error === 'object' && 'code' in error) {
        const code = (error as {code?: unknown}).code;
        if (typeof code === 'string' || typeof code === 'number') return String(code);
    }
    if (error instanceof Error && error.name.trim().length > 0) return error.name;
    return typeof error;
}

function boundedErrorCode(value: string, fallback: string): string {
    const normalized = redactWorkflowSensitiveString(value)
        .trim()
        .replace(/[^A-Za-z0-9_.:-]+/gu, '_')
        .replace(/^_+|_+$/gu, '');
    if (normalized.length > 0) return normalized.slice(0, AUDIT_ERROR_CODE_MAX_LENGTH);
    const normalizedFallback = fallback.trim().replace(/[^A-Za-z0-9_.:-]+/gu, '_');
    return normalizedFallback.slice(0, AUDIT_ERROR_CODE_MAX_LENGTH) || 'operation_failed';
}

function boundedErrorMessage(value: string, fallback: string): string {
    const redacted = redactWorkflowSensitiveString(value).trim();
    const message = redacted.length > 0 ? redacted : fallback.trim();
    return message.slice(0, AUDIT_ERROR_MESSAGE_MAX_LENGTH) || 'Operation failed.';
}

import {Buffer} from 'node:buffer';
import {z} from 'zod';
export const WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES = 500;
export const WORKSPACE_INSPECTION_MAX_CHANGED_PATHS = 500;
export const WORKSPACE_INSPECTION_MAX_DIFF_ERRORS = 64;
export const WORKSPACE_INSPECTION_MAX_ERRORS = 4;
export const WORKSPACE_INSPECTION_MAX_PATH_BYTES = 256;
export const WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES = 384;
export const WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES = 512 * 1024;
function serializedUtf8Bytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
const RepositoryPathSchema = z.string()
    .min(1)
    .max(WORKSPACE_INSPECTION_MAX_PATH_BYTES)
    .refine(
        (value) => serializedUtf8Bytes(value) <= WORKSPACE_INSPECTION_MAX_PATH_BYTES,
        `Expected a path whose serialized UTF-8 size does not exceed ${WORKSPACE_INSPECTION_MAX_PATH_BYTES} bytes.`,
    )
    .refine((value) => {
        if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false;
        return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
    }, 'Expected a repository-relative path without empty or dot segments.');
const BoundedMessageSchema = z.string()
    .min(1)
    .max(WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES)
    .refine(
        (value) => serializedUtf8Bytes(value) <= WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES,
        `Expected a message whose serialized UTF-8 size does not exceed ${WORKSPACE_INSPECTION_MAX_MESSAGE_BYTES} bytes.`,
    );
export const WorkspaceInspectionSchema = z.object({
    schemaVersion: z.literal(1),
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
    dirty: z.boolean(),
    statusEntries: z.array(z.object({
        status: z.string().regex(/^[ MADRCUT?!]{2}$/),
        path: RepositoryPathSchema,
        originalPath: RepositoryPathSchema.nullable(),
    }).strict()).max(WORKSPACE_INSPECTION_MAX_STATUS_ENTRIES),
    statusTruncated: z.boolean(),
    changedPaths: z.array(RepositoryPathSchema).max(WORKSPACE_INSPECTION_MAX_CHANGED_PATHS),
    changedPathsTruncated: z.boolean(),
    diffCheck: z.object({
        ok: z.boolean(),
        errors: z.array(BoundedMessageSchema).max(WORKSPACE_INSPECTION_MAX_DIFF_ERRORS),
        truncated: z.boolean(),
    }).strict(),
    errors: z.array(BoundedMessageSchema).max(WORKSPACE_INSPECTION_MAX_ERRORS),
}).strict().refine(
    (value) => serializedUtf8Bytes(value) <= WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES,
    `Expected workspace inspection metadata not to exceed ${WORKSPACE_INSPECTION_MAX_SERIALIZED_BYTES} serialized UTF-8 bytes.`,
);
export type WorkspaceInspection = z.infer<typeof WorkspaceInspectionSchema>;
export function parseWorkspaceInspection(value: string): WorkspaceInspection {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value) as unknown;
    } catch {
        throw new Error('Workspace inspector returned invalid JSON.');
    }
    const result = WorkspaceInspectionSchema.safeParse(parsed);
    if (!result.success) {
        throw new Error(`Workspace inspector returned an invalid payload: ${result.error.message}`);
    }
    return result.data;
}

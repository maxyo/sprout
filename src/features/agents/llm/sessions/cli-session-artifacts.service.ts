import {Injectable} from '@nestjs/common';
import {chmod, lstat, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {isRecord} from '../../../../shared/utils/unknown.utils';
import type {LlmProvider} from '../contracts/provider';
import {LlmContinuationStore} from './llm-continuation.store';
import {
    LlmContinuationResultSnapshotSchema,
    type ExecutorStateFile,
    type LlmContinuationAccess,
    type LlmContinuationExpiryPolicy,
    type LlmContinuationResultSnapshot,
    type LlmContinuationUsage,
} from './llm-continuation.types';
type CliContinuationUsage = Exclude<LlmContinuationUsage, 'formation_seed'>;
const MAX_SNAPSHOT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_SCANNED_ENTRIES = 4096;
const MAX_DIRECTORY_DEPTH = 8;
const MAX_RELATIVE_PATH_BYTES = 1024;
@Injectable()
export class CliSessionArtifactsService {
    constructor(private readonly sessions: LlmContinuationStore) {}
    async hydrate(params: {
        continuationId: string;
        usage: CliContinuationUsage;
        access: LlmContinuationAccess;
        agentName: string;
        scopeId: string | null;
        artifactDir: string;
        projectCwd?: string;
    }): Promise<{nativeSessionId: string} | null> {
        const snapshot = await this.sessions.load({
            id: params.continuationId,
            usage: params.usage,
            access: params.access,
            stateKind: 'executor_state',
            ...(params.usage === 'interactive'
                ? {agentName: params.agentName, scopeId: params.scopeId}
                : {}),
        });
        if (snapshot === null) return null;
        const nativeSessionId = snapshot.state.nativeSessionId;
        if (nativeSessionId === null) {
            throw new Error('CLI continuation has no native provider session id');
        }
        const files = snapshot.state.files;
        if (files.length !== 1) {
            throw new Error('CLI session snapshot must contain exactly one provider session artifact');
        }
        await rm(params.artifactDir, {recursive: true, force: true});
        await mkdir(params.artifactDir, {recursive: true, mode: 0o700});
        const normalizedFiles: ExecutorStateFile[] = [];
        let totalBytes = 0;
        for (const file of files) {
            const normalized = normalizeSnapshotFile(file);
            if (!isPersistedSessionArtifactPath(params.access.provider, normalized.path, nativeSessionId)) {
                throw new Error('CLI session snapshot contains a non-session artifact');
            }
            totalBytes += decodedBase64Size(normalized.contentBase64);
            if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
                throw new Error('CLI session snapshot exceeds the bounded total-size limit');
            }
            normalizedFiles.push(normalized);
            const targetPath = resolveInside(params.artifactDir, normalized.path);
            await mkdir(path.dirname(targetPath), {recursive: true, mode: 0o700});
            const options = normalized.mode !== undefined ? {mode: normalized.mode} : undefined;
            await writeFile(targetPath, Buffer.from(normalized.contentBase64, 'base64'), options);
            if (normalized.mode !== undefined) {
                await chmod(targetPath, normalized.mode);
            }
        }
        if (params.access.provider === 'claude' && params.projectCwd) {
            await hydrateClaudeProjectAlias(params.artifactDir, nativeSessionId, params.projectCwd, normalizedFiles);
        }
        return {nativeSessionId};
    }
    async capture(params: {
        parentId: string | null;
        usage: CliContinuationUsage;
        access: LlmContinuationAccess;
        nativeSessionId: string;
        agentName: string;
        scopeId: string | null;
        expiryPolicy?: LlmContinuationExpiryPolicy;
        artifactDir: string;
        projectCwd?: string;
    }): Promise<LlmContinuationResultSnapshot> {
        const files = await collectSessionSnapshotFiles(
            params.artifactDir,
            params.access.provider,
            params.nativeSessionId,
            params.projectCwd,
        );
        if (files.length !== 1) {
            throw new Error(`${params.access.provider} CLI did not persist the exact completed session artifact`);
        }
        const snapshot = await this.sessions.create({
            parentId: params.parentId,
            usage: params.usage,
            access: params.access,
            agentName: params.agentName,
            scopeId: params.scopeId,
            expiryPolicy: params.expiryPolicy,
            state: {
                kind: 'executor_state',
                files,
                nativeSessionId: params.nativeSessionId,
            },
        });
        return LlmContinuationResultSnapshotSchema.parse({
            id: snapshot.id,
            stateDigest: snapshot.stateDigest,
            usage: snapshot.usage,
            expiresAt: snapshot.expiresAt,
            access: {teamId: snapshot.access.teamId},
        });
    }
}
async function hydrateClaudeProjectAlias(
    artifactDir: string,
    sessionId: string,
    projectCwd: string,
    files: ExecutorStateFile[],
): Promise<void> {
    const source = findClaudeSessionFile(files, sessionId);
    if (!source) return;
    const targetPath = claudeProjectSessionPath(sessionId, projectCwd);
    if (source.path === targetPath) return;
    const absoluteTarget = resolveInside(artifactDir, targetPath);
    await mkdir(path.dirname(absoluteTarget), {recursive: true, mode: 0o700});
    const options = source.mode !== undefined ? {mode: source.mode} : undefined;
    await writeFile(absoluteTarget, Buffer.from(source.contentBase64, 'base64'), options);
    if (source.mode !== undefined) {
        await chmod(absoluteTarget, source.mode);
    }
}
function findClaudeSessionFile(files: ExecutorStateFile[], sessionId: string): ExecutorStateFile | null {
    const sessionFiles = files.filter((file) => isClaudeSessionFile(file.path, sessionId));
    return sessionFiles[sessionFiles.length - 1] ?? null;
}
function isClaudeSessionFile(filePath: string, sessionId: string): boolean {
    const parts = filePath.split('/');
    return parts.length === 2
        && /^-[A-Za-z0-9-]*$/u.test(parts[0] ?? '')
        && parts[1] === `${sessionId}.jsonl`;
}
function claudeProjectSessionPath(sessionId: string, projectCwd: string): string {
    return `${claudeProjectSlug(projectCwd)}/${sessionId}.jsonl`;
}
function claudeProjectSlug(projectCwd: string): string {
    return path.resolve(projectCwd).replace(/[^A-Za-z0-9]/g, '-');
}
async function collectSessionSnapshotFiles(
    root: string,
    provider: LlmProvider,
    sessionId: string,
    projectCwd: string | undefined,
): Promise<ExecutorStateFile[]> {
    try {
        const stat = await lstat(root);
        if (!stat.isDirectory()) return [];
    } catch {
        return [];
    }
    const scan = {entries: 0, totalBytes: 0};
    const files = await collectSnapshotFilesRecursive(root, '', 0, scan, provider, sessionId, projectCwd);
    return files.sort((left, right) => left.path.localeCompare(right.path));
}
async function collectSnapshotFilesRecursive(
    root: string,
    relativeDir: string,
    depth: number,
    scan: {entries: number; totalBytes: number},
    provider: LlmProvider,
    sessionId: string,
    projectCwd: string | undefined,
): Promise<ExecutorStateFile[]> {
    if (depth > MAX_DIRECTORY_DEPTH) {
        throw new Error('CLI session artifact directory nesting exceeds the bounded limit');
    }
    const dirPath = relativeDir ? resolveInside(root, relativeDir) : root;
    const entries = await readdir(dirPath, {withFileTypes: true});
    const files: ExecutorStateFile[] = [];
    for (const entry of entries) {
        scan.entries += 1;
        if (scan.entries > MAX_SCANNED_ENTRIES) {
            throw new Error('CLI session artifact directory exceeds the bounded entry limit');
        }
        const relativePath = relativeDir
            ? path.posix.join(relativeDir, entry.name)
            : entry.name;
        if (Buffer.byteLength(relativePath, 'utf8') > MAX_RELATIVE_PATH_BYTES) {
            throw new Error('CLI session artifact path exceeds the bounded limit');
        }
        const absolutePath = resolveInside(root, relativePath);
        if (entry.isDirectory()) {
            files.push(...await collectSnapshotFilesRecursive(
                root,
                relativePath,
                depth + 1,
                scan,
                provider,
                sessionId,
                projectCwd,
            ));
            continue;
        }
        if (!entry.isFile() || !isSessionArtifactPath(provider, relativePath, sessionId, projectCwd)) continue;
        const stat = await lstat(absolutePath);
        if (!stat.isFile()) continue;
        if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
            throw new Error('CLI session artifact exceeds the bounded file-size limit');
        }
        scan.totalBytes += stat.size;
        if (scan.totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
            throw new Error('CLI session artifacts exceed the bounded total-size limit');
        }
        files.push({
            path: relativePath,
            contentBase64: (await readFile(absolutePath)).toString('base64'),
            mode: 0o600,
        });
    }
    return files;
}
function isSessionArtifactPath(
    provider: LlmProvider,
    filePath: string,
    sessionId: string,
    projectCwd: string | undefined,
): boolean {
    const normalizedSessionId = requireSafeNativeSessionId(sessionId);
    if (provider === 'claude') {
        return projectCwd !== undefined
            && filePath === claudeProjectSessionPath(normalizedSessionId, projectCwd);
    }
    return isCodexSessionFile(filePath, normalizedSessionId);
}
function isPersistedSessionArtifactPath(
    provider: LlmProvider,
    filePath: string,
    sessionId: string,
): boolean {
    const normalizedSessionId = requireSafeNativeSessionId(sessionId);
    if (provider === 'claude') return isClaudeSessionFile(filePath, normalizedSessionId);
    return isCodexSessionFile(filePath, normalizedSessionId);
}
function isCodexSessionFile(filePath: string, sessionId: string): boolean {
    const parts = filePath.split('/');
    if (parts.length !== 4) return false;
    const [year, month, day, baseName] = parts;
    return /^\d{4}$/u.test(year)
        && /^\d{2}$/u.test(month)
        && /^\d{2}$/u.test(day)
        && baseName.startsWith('rollout-')
        && baseName.endsWith(`-${sessionId}.jsonl`);
}
function requireSafeNativeSessionId(value: string): string {
    const normalized = value.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/u.test(normalized)) {
        throw new Error('CLI native session id is invalid');
    }
    return normalized;
}
function normalizeSnapshotFile(value: unknown): ExecutorStateFile {
    if (!isRecord(value)) {
        throw new Error('CLI session snapshot file entry must be an object');
    }
    const rawPath = value.path;
    const rawContent = value.contentBase64;
    const rawMode = value.mode;
    if (typeof rawPath !== 'string' || typeof rawContent !== 'string') {
        throw new Error('CLI session snapshot file entry is malformed');
    }
    const normalizedPath = normalizeRelativePath(rawPath);
    const decodedBytes = decodedBase64Size(rawContent);
    if (decodedBytes > MAX_SNAPSHOT_FILE_BYTES) {
        throw new Error('CLI session snapshot file exceeds the bounded file-size limit');
    }
    const mode = typeof rawMode === 'number' && Number.isInteger(rawMode)
        ? rawMode & 0o600
        : undefined;
    return {
        path: normalizedPath,
        contentBase64: rawContent,
        ...(mode !== undefined ? {mode} : {}),
    };
}
function decodedBase64Size(value: string): number {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
        throw new Error('CLI session snapshot file content is not valid base64');
    }
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    return (value.length / 4) * 3 - padding;
}
function resolveInside(root: string, relativePath: string): string {
    const normalized = normalizeRelativePath(relativePath);
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, ...normalized.split('/'));
    if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new Error('CLI session snapshot path escapes its artifact root');
    }
    return resolved;
}
function normalizeRelativePath(value: string): string {
    const normalized = value.replace(/\\/g, '/').trim();
    if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) {
        throw new Error('CLI session snapshot path is invalid');
    }
    const parts = normalized.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) {
        throw new Error('CLI session snapshot path is invalid');
    }
    return parts.join('/');
}

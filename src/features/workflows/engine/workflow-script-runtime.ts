import {fork, spawnSync, type ChildProcess} from 'node:child_process';
import {join} from 'node:path';
import {z} from 'zod';

export type WorkflowScriptKind = 'expression' | 'code';
export type WorkflowScriptOptions = Readonly<{
    timeoutMs?: number;
    signal?: AbortSignal;
}>;

export const WORKFLOW_SCRIPT_MAX_JSON_BYTES = 8 * 1024 * 1024;
export const WORKFLOW_SCRIPT_MAX_DEPTH = 64;
const MAX_SOURCE_LENGTH = 1024 * 1024;
const STARTUP_ALLOWANCE_MS = 5_000;
const MAX_WORKERS = 4;
const MAX_QUEUED_JOBS = 128;
const IDLE_TIMEOUT_MS = 5_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const ScriptErrorCodeSchema = z.enum([
    'workflow_script_invalid_json',
    'workflow_script_invalid_request',
    'workflow_script_execution_failed',
    'workflow_script_timeout',
    'workflow_script_aborted',
    'workflow_script_worker_failed',
    'workflow_script_pool_full',
]);
type ScriptErrorCode = z.infer<typeof ScriptErrorCodeSchema>;

export class WorkflowScriptError extends Error {
    public constructor(public readonly code: ScriptErrorCode, message: string) {
        super(message);
        this.name = 'WorkflowScriptError';
    }
}

export const WorkflowScriptRequestSchema = z.object({
    id: z.number().int().positive(),
    source: z.string().min(1).max(MAX_SOURCE_LENGTH),
    mode: z.enum(['expression', 'code']),
    scopeJson: z.string().max(WORKFLOW_SCRIPT_MAX_JSON_BYTES),
    timeoutMs: z.number().int().min(1).max(30_000),
}).strict();
export type WorkflowScriptRequest = z.infer<typeof WorkflowScriptRequestSchema>;

export const WorkflowScriptResponseSchema = z.discriminatedUnion('type', [
    z.object({type: z.literal('ready')}).strict(),
    z.object({
        type: z.literal('result'),
        id: z.number().int().positive(),
        json: z.string().max(WORKFLOW_SCRIPT_MAX_JSON_BYTES),
    }).strict(),
    z.object({
        type: z.literal('error'),
        id: z.number().int().positive(),
        code: ScriptErrorCodeSchema,
        message: z.string().max(4_096),
    }).strict(),
]);
export type WorkflowScriptResponse = z.infer<typeof WorkflowScriptResponseSchema>;

const JsonSchema = z.json();
const ScopeSchema = z.record(z.string(), JsonSchema);
let nextJobId = 0;

export function serializeWorkflowScriptJson(value: unknown): string {
    const ancestors = new Set<object>();
    const visit = (current: unknown, depth: number): unknown => {
        if (depth > WORKFLOW_SCRIPT_MAX_DEPTH) {
            throw invalidJson('JSON nesting exceeds the workflow script limit.');
        }
        if (current === null || typeof current === 'string' || typeof current === 'boolean') return current;
        if (typeof current === 'number' && Number.isFinite(current)) return current;
        if (typeof current !== 'object') {
            throw invalidJson('Workflow script values must be finite JSON data; undefined and functions are forbidden.');
        }
        const prototype: unknown = Object.getPrototypeOf(current);
        const array = Array.isArray(current);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
            throw invalidJson('Workflow script JSON cannot contain class instances or custom prototypes.');
        }
        if (ancestors.has(current)) throw invalidJson('Workflow script JSON cannot contain cycles.');
        ancestors.add(current);
        const descriptors = Object.getOwnPropertyDescriptors(current);
        const keys = Reflect.ownKeys(descriptors);
        const snapshot: unknown[] | Record<string, unknown> = array ? [] : Object.create(null) as Record<string, unknown>;
        if (array && keys.length !== current.length + 1) {
            throw invalidJson('Workflow script JSON cannot contain sparse arrays or extra array properties.');
        }
        for (const key of keys) {
            if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
                throw invalidJson('Workflow script JSON contains a forbidden property.');
            }
            if (array && key === 'length') continue;
            if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= current.length)) {
                throw invalidJson('Workflow script JSON cannot contain extra array properties.');
            }
            const descriptor = descriptors[key];
            if (!('value' in descriptor) || !descriptor.enumerable) {
                throw invalidJson('Workflow script JSON cannot contain accessors or hidden properties.');
            }
            const nested: unknown = descriptor.value;
            Object.defineProperty(snapshot, key, {value: visit(nested, depth + 1), enumerable: true});
        }
        ancestors.delete(current);
        return snapshot;
    };
    const json = JSON.stringify(visit(value, 0));
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > WORKFLOW_SCRIPT_MAX_JSON_BYTES) {
        throw invalidJson('Workflow script JSON exceeds the size limit.');
    }
    return json;
}

function invalidJson(message: string): WorkflowScriptError {
    return new WorkflowScriptError('workflow_script_invalid_json', message);
}

export function parseWorkflowScriptJson(json: string): unknown {
    if (Buffer.byteLength(json, 'utf8') > WORKFLOW_SCRIPT_MAX_JSON_BYTES) {
        throw invalidJson('Workflow script JSON exceeds the size limit.');
    }
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        throw invalidJson('Workflow script returned malformed JSON.');
    }
    serializeWorkflowScriptJson(value);
    return JsonSchema.parse(value);
}

export function parseWorkflowScriptScope(json: string): Record<string, unknown> {
    return ScopeSchema.parse(parseWorkflowScriptJson(json));
}

function createRequest(
    source: string,
    scope: Readonly<Record<string, unknown>>,
    mode: WorkflowScriptKind,
    options: WorkflowScriptOptions,
): WorkflowScriptRequest {
    if (options.signal?.aborted) throw aborted();
    const scopeJson = serializeWorkflowScriptJson(scope);
    const validated = WorkflowScriptRequestSchema.safeParse({
        id: ++nextJobId,
        source,
        mode,
        scopeJson,
        timeoutMs: options.timeoutMs ?? (mode === 'code' ? 2_000 : 250),
    });
    if (!validated.success) {
        throw new WorkflowScriptError('workflow_script_invalid_request', 'Invalid workflow JavaScript request or execution timeout.');
    }
    parseWorkflowScriptScope(scopeJson);
    return validated.data;
}

function workerLaunch(): {path: string; execArgv: string[]; env: NodeJS.ProcessEnv} {
    const development = __filename.endsWith('.ts');
    return {
        path: join(__dirname, `workflow-script-worker.${development ? 'ts' : 'js'}`),
        execArgv: development ? ['-r', require.resolve('ts-node/register/transpile-only')] : [],
        env: {
            ...process.env,
            NODE_OPTIONS: '',
            ...(development ? {TS_NODE_PROJECT: join(__dirname, '../../../../tsconfig.json')} : {}),
        },
    };
}

function decodeResponse(raw: unknown, requestId: number): unknown {
    const parsed = WorkflowScriptResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.type === 'ready' || parsed.data.id !== requestId) {
        throw new WorkflowScriptError('workflow_script_worker_failed', 'Workflow script worker returned an invalid response.');
    }
    const response = parsed.data;
    if (response.type === 'error') throw new WorkflowScriptError(response.code, response.message);
    return parseWorkflowScriptJson(response.json);
}

export function executeWorkflowScript(
    source: string,
    scope: Readonly<Record<string, unknown>>,
    kind: WorkflowScriptKind = 'expression',
    options: WorkflowScriptOptions = {},
): unknown {
    const request = createRequest(source, scope, kind, options);
    const launch = workerLaunch();
    const result = spawnSync(process.execPath, [...launch.execArgv, launch.path, '--once'], {
        input: JSON.stringify(request),
        encoding: 'utf8',
        timeout: request.timeoutMs + STARTUP_ALLOWANCE_MS,
        killSignal: 'SIGKILL',
        maxBuffer: WORKFLOW_SCRIPT_MAX_JSON_BYTES + 64 * 1024,
        env: launch.env,
        windowsHide: true,
    });
    if (result.error) {
        const code = 'code' in result.error ? result.error.code : undefined;
        throw new WorkflowScriptError(
            code === 'ETIMEDOUT' ? 'workflow_script_timeout' : 'workflow_script_worker_failed',
            code === 'ETIMEDOUT' ? 'Workflow script exceeded its execution deadline.' : 'Workflow script worker could not execute.',
        );
    }
    if (result.status !== 0) {
        throw new WorkflowScriptError('workflow_script_worker_failed', 'Workflow script worker exited before returning a result.');
    }
    let response: unknown;
    try {
        response = JSON.parse(result.stdout);
    } catch {
        throw new WorkflowScriptError('workflow_script_worker_failed', 'Workflow script worker returned malformed output.');
    }
    return decodeResponse(response, request.id);
}

type PendingJob = {
    request: WorkflowScriptRequest;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    abortListener?: () => void;
    timer?: NodeJS.Timeout;
    settled: boolean;
};
type WorkerSlot = {
    child: ChildProcess;
    job?: PendingJob;
    ready: boolean;
    idleTimer?: NodeJS.Timeout;
};

function aborted(): WorkflowScriptError {
    return new WorkflowScriptError('workflow_script_aborted', 'Workflow script execution was aborted.');
}

class WorkflowScriptPool {
    private readonly workers = new Set<WorkerSlot>();
    private readonly queue: PendingJob[] = [];
    private exitHandlerRegistered = false;

    public run(request: WorkflowScriptRequest, signal?: AbortSignal): Promise<unknown> {
        if (signal?.aborted) return Promise.reject(aborted());
        if (this.queue.length >= MAX_QUEUED_JOBS) {
            return Promise.reject(new WorkflowScriptError('workflow_script_pool_full', 'Workflow script queue is full.'));
        }
        if (!this.exitHandlerRegistered) {
            process.once('exit', () => { this.close(); });
            this.exitHandlerRegistered = true;
        }
        return new Promise((resolve, reject) => {
            const job: PendingJob = {request, resolve, reject, signal, settled: false};
            job.abortListener = () => {
                const slot = [...this.workers].find((worker) => worker.job === job);
                if (slot) this.removeWorker(slot);
                const index = this.queue.indexOf(job);
                if (index >= 0) this.queue.splice(index, 1);
                this.finish(job, aborted());
                this.dispatch();
            };
            signal?.addEventListener('abort', job.abortListener, {once: true});
            this.queue.push(job);
            if (signal?.aborted) job.abortListener();
            else this.dispatch();
        });
    }

    public close(): void {
        const jobs = [...this.queue.splice(0)];
        for (const slot of this.workers) {
            if (slot.job) jobs.push(slot.job);
            this.removeWorker(slot);
        }
        for (const job of jobs) this.finish(job, aborted());
    }

    private dispatch(): void {
        while (this.queue.length > 0) {
            let slot = [...this.workers].find((worker) => !worker.job);
            if (!slot && this.workers.size >= MAX_WORKERS) return;
            const job = this.queue.shift();
            if (!job) return;
            try {
                slot ??= this.createWorker();
            } catch {
                this.finish(job, new WorkflowScriptError('workflow_script_worker_failed', 'Workflow script worker could not start.'));
                continue;
            }
            slot.job = job;
            if (slot.idleTimer) clearTimeout(slot.idleTimer);
            slot.child.ref();
            slot.child.channel?.ref();
            const leased = slot;
            job.timer = setTimeout(() => {
                this.removeWorker(leased);
                this.finish(job, new WorkflowScriptError('workflow_script_timeout', 'Workflow script exceeded its execution deadline.'));
                this.dispatch();
            }, job.request.timeoutMs + STARTUP_ALLOWANCE_MS);
            if (slot.ready) this.send(slot);
        }
    }

    private createWorker(): WorkerSlot {
        const launch = workerLaunch();
        const child = fork(launch.path, [], {
            execArgv: launch.execArgv,
            env: launch.env,
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            serialization: 'json',
        });
        const slot: WorkerSlot = {child, ready: false};
        this.workers.add(slot);
        child.on('message', (raw: unknown) => { this.receive(slot, raw); });
        child.on('error', () => { this.workerFailed(slot); });
        child.on('exit', () => { this.workerFailed(slot); });
        return slot;
    }

    private send(slot: WorkerSlot): void {
        if (!slot.job || !this.workers.has(slot)) return;
        slot.child.send(slot.job.request, (error) => {
            if (error) this.workerFailed(slot);
        });
    }

    private receive(slot: WorkerSlot, raw: unknown): void {
        if (!this.workers.has(slot)) return;
        const parsed = WorkflowScriptResponseSchema.safeParse(raw);
        if (!parsed.success) {
            this.workerFailed(slot);
            return;
        }
        if (parsed.data.type === 'ready') {
            if (slot.ready) this.workerFailed(slot);
            else {
                slot.ready = true;
                this.send(slot);
            }
            return;
        }
        const job = slot.job;
        if (!job) {
            this.workerFailed(slot);
            return;
        }
        slot.job = undefined;
        try {
            this.finish(job, undefined, decodeResponse(parsed.data, job.request.id));
        } catch (error) {
            this.finish(job, error instanceof Error ? error : new Error('Workflow script failed.'));
        }
        slot.child.unref();
        slot.child.channel?.unref();
        slot.idleTimer = setTimeout(() => { this.removeWorker(slot); }, IDLE_TIMEOUT_MS);
        slot.idleTimer.unref();
        this.dispatch();
    }

    private workerFailed(slot: WorkerSlot): void {
        if (!this.workers.has(slot)) return;
        const job = slot.job;
        this.removeWorker(slot);
        if (job) this.finish(job, new WorkflowScriptError('workflow_script_worker_failed', 'Workflow script worker exited unexpectedly.'));
        this.dispatch();
    }

    private removeWorker(slot: WorkerSlot): void {
        this.workers.delete(slot);
        if (slot.idleTimer) clearTimeout(slot.idleTimer);
        slot.child.removeAllListeners('message');
        slot.child.kill('SIGKILL');
        slot.child.unref();
        slot.child.channel?.unref();
    }

    private finish(job: PendingJob, error?: Error, value?: unknown): void {
        if (job.settled) return;
        job.settled = true;
        if (job.timer) clearTimeout(job.timer);
        if (job.abortListener) job.signal?.removeEventListener('abort', job.abortListener);
        if (error) job.reject(error);
        else job.resolve(value);
    }
}

const pool = new WorkflowScriptPool();

export function executeWorkflowScriptAsync(
    source: string,
    scope: Readonly<Record<string, unknown>>,
    kind: WorkflowScriptKind = 'expression',
    options: WorkflowScriptOptions = {},
): Promise<unknown> {
    try {
        return pool.run(createRequest(source, scope, kind, options), options.signal);
    } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('Invalid workflow script request.'));
    }
}

export function closeWorkflowScriptPool(): void {
    pool.close();
}

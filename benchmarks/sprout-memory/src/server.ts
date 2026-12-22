import path from 'node:path';
import {buildDerivedImage, buildEvalBaseImage, DEFAULT_EVAL_IMAGE} from '../../shared/src/docker';
import {startManagedServer, type ManagedServer, type ManagedServerMount} from '../../shared/src/managed-server';
import {makeStateDirectory} from '../../shared/src/paths';
import type {ModelBindings, RetrievalProfile} from './contracts';

export const BENCH_IMAGE = 'sprout:sprout-memory';
export const BENCH_STATE_DIRECTORY = '/benchmark-state';
export const BENCH_CONFIG_CONTAINER_PATH = '/opt/sprout/config.eval.json';
export const BENCH_READINESS_TIMEOUT_MS = 300_000;

/**
 * Boundary values the server refuses at boot. app.config.ts caps
 * memory.searchMaxResults at 200 (MAX_MEMORY_SEARCH_MAX_RESULTS) and requires at least
 * 60_000ms for memory.retention.liveObservationTtlMs and .quarantineAgeMs, so raising
 * the first or lowering the last two turns a benchmark run into a container that never
 * becomes ready. server-env.test.ts asserts them instead.
 */
export const MEMORY_SEARCH_MAX_RESULTS = 200;
export const MAX_MEMORY_SEARCH_MAX_RESULTS = 200;
export const MIN_RETENTION_INTERVAL_LIKE_MS = 60_000;
export const BENCH_LIVE_OBSERVATION_TTL_MS = 600_000;
export const BENCH_QUARANTINE_AGE_MS = 900_000;

export type BenchStateDirectories = {
    /** Container-side state root; the host directory is bind-mounted onto it. */
    containerStateDirectory?: string;
};

export function resolveServerEnv(
    profile: RetrievalProfile,
    models: ModelBindings,
    stateDirs: BenchStateDirectories = {},
): Record<string, string> {
    assertEnvBounds();
    const state = stateDirs.containerStateDirectory ?? BENCH_STATE_DIRECTORY;
    const vectorEnabled = profile === 'fts+vector';
    return {
        MEMORY_ENABLED: 'true',
        MEMORY_HISTORY_ENABLED: 'true',
        MEMORY_STORAGE_PATH: `${state}/memory.sqlite`,
        STORAGE_PATH: `${state}/sprout.sqlite`,
        MEMORY_SEARCH_MAX_RESULTS: String(MEMORY_SEARCH_MAX_RESULTS),
        MEMORY_FORMATION_MODE: 'auto',
        MEMORY_FORMATION_TIMEOUT_MS: '300000',
        MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI: models.extraction.model,
        MEMORY_FORMATION_RECONCILE_MODEL_OPENAI: models.reconciliation.model,
        MEMORY_FORMATION_CONSOLIDATION_MODEL_OPENAI: models.consolidation.model,
        // A background sweep would falsify the read-only memory_unchanged invariant: it can
        // invalidate live observations, quarantine and resolve contradictions between a probe's
        // before- and after-snapshot. Retention is driven explicitly through
        // POST /bench/formation/drain with passes: ['retention'] instead.
        MEMORY_RETENTION_ENABLED: 'false',
        MEMORY_RETENTION_INTERVAL_MS: '3600000',
        MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS: String(BENCH_LIVE_OBSERVATION_TTL_MS),
        MEMORY_RETENTION_QUARANTINE_AGE_MS: String(BENCH_QUARANTINE_AGE_MS),
        MEMORY_VECTOR_ENABLED: String(vectorEnabled),
        MEMORY_EMBEDDING_ENABLED: String(vectorEnabled),
        MCP_TOOL_CALL_LOGGING_ENABLED: 'true',
        MCP_TOOL_CALL_LOGGING_INCLUDE_PRIVATE_PAYLOADS: 'true',
        LLM_RUNTIME_SESSIONS_DIR: `${state}/sessions`,
        NODE_OPTIONS: '--max-old-space-size=8192',
    };
}

export function benchServerMounts(options: {
    repositoryRoot: string;
    hostStateDirectory: string;
    containerStateDirectory?: string;
}): ManagedServerMount[] {
    return [
        {
            hostPath: path.join(options.repositoryRoot, 'test', 'eval', 'config.eval.json'),
            containerPath: BENCH_CONFIG_CONTAINER_PATH,
            readOnly: true,
        },
        {
            hostPath: options.hostStateDirectory,
            containerPath: options.containerStateDirectory ?? BENCH_STATE_DIRECTORY,
            readOnly: false,
        },
    ];
}

export function createBenchStateDirectory(): string {
    return makeStateDirectory('sprout-memory-benchmark-');
}

export function assertManagedProfileSupported(profile: RetrievalProfile): void {
    if (profile === 'fts+vector') {
        throw new Error(
            'Managed fts+vector runs require a real memory embedding credential, but the '
            + 'sprout-memory runner does not provision one. Start a credentialed benchmark '
            + 'server separately and attach with --server-url.',
        );
    }
}

export async function startBenchServer(options: {
    repositoryRoot: string;
    profile: RetrievalProfile;
    baseUrl: string;
    image?: string;
    models: ModelBindings;
    hostStateDirectory?: string;
    containerName?: string;
    readinessTimeoutMs?: number;
}): Promise<ManagedServer> {
    assertManagedProfileSupported(options.profile);
    const hostStateDirectory = options.hostStateDirectory ?? createBenchStateDirectory();
    return startManagedServer({
        image: options.image ?? BENCH_IMAGE,
        baseUrl: options.baseUrl,
        stateDirectory: hostStateDirectory,
        ...(options.containerName === undefined ? {} : {containerName: options.containerName}),
        env: resolveServerEnv(options.profile, options.models),
        mounts: benchServerMounts({
            repositoryRoot: options.repositoryRoot,
            hostStateDirectory,
        }),
        readiness: {
            method: 'POST',
            path: '/eval/run',
            body: {},
            timeoutMs: options.readinessTimeoutMs ?? BENCH_READINESS_TIMEOUT_MS,
        },
    });
}

export function benchDockerfile(repositoryRoot: string): string {
    return path.join(repositoryRoot, 'benchmarks', 'sprout-memory', 'Dockerfile');
}

export async function buildImages(options: {
    repositoryRoot: string;
    image?: string;
    evalImage?: string;
    buildArgs?: Readonly<Record<string, string>>;
}): Promise<{evalImage: string; image: string}> {
    const evalImage = await buildEvalBaseImage({
        repositoryRoot: options.repositoryRoot,
        tag: options.evalImage ?? DEFAULT_EVAL_IMAGE,
    });
    const image = options.image ?? BENCH_IMAGE;
    await buildDerivedImage({
        repositoryRoot: options.repositoryRoot,
        dockerfile: benchDockerfile(options.repositoryRoot),
        targetImage: image,
        buildArgs: {EVAL_IMAGE: evalImage, ...(options.buildArgs ?? {})},
    });
    return {evalImage, image};
}

function assertEnvBounds(): void {
    if (MEMORY_SEARCH_MAX_RESULTS > MAX_MEMORY_SEARCH_MAX_RESULTS) {
        throw new Error(
            `memory.searchMaxResults ${String(MEMORY_SEARCH_MAX_RESULTS)} exceeds the configured `
            + `maximum ${String(MAX_MEMORY_SEARCH_MAX_RESULTS)}`,
        );
    }
    for (const [name, value] of [
        ['memory.retention.liveObservationTtlMs', BENCH_LIVE_OBSERVATION_TTL_MS],
        ['memory.retention.quarantineAgeMs', BENCH_QUARANTINE_AGE_MS],
    ] as const) {
        if (value < MIN_RETENTION_INTERVAL_LIKE_MS) {
            throw new Error(
                `${name} ${String(value)} is below the configured minimum `
                + `${String(MIN_RETENTION_INTERVAL_LIKE_MS)}`,
            );
        }
    }
}

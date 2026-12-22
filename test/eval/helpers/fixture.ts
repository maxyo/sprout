import {after, before} from 'node:test';
import {existsSync} from 'node:fs';
import {
    createRetryableCleanup,
    dockerAvailable,
    disposeFallbackDockerConfig,
    ensureEvalImage,
    ensureEvalWorkerImage,
    inspectEvalImageId,
    resolveEvalRunMarker,
    startEvalContainer,
    type EvalContainer,
} from './docker-runner';
import {
    EVAL_API_KEY_ENV,
    getEvalApiKey,
    getEvalRuntimeMode,
    getOptionalEnv,
    loadEvalEnv,
} from './env';
import {postEvalCredentials} from './eval-client';
import type {
    EvalCredentialKind,
    EvalCredentialSeedRequest,
    EvalRuntimeMode,
} from '../overlay/src/eval/eval-request-contracts';
import type {EvalContextCompactionConfig} from '../runner/case-schema';

export type {EvalCredentialKind, EvalRuntimeMode};

export type LlmCredential = {
    credentialKind: EvalCredentialKind;
    accessToken: string;
};

export type EvalFixture = {
    container: EvalContainer;
    imageId: string | null;
    workerImageId: string | null;
    runTimeoutMs: number;
    runtimeMode: EvalRuntimeMode;
    codex: LlmCredential | null;
    claude: LlmCredential | null;
};

export type EvalFixtureAcquireOptions = {
    contextCompaction?: EvalContextCompactionConfig;
};

export type SuiteRequirements = {
    requireCodexToken?: boolean;
    requireClaudeToken?: boolean;
    requireAllOf?: Array<EvalCredentialProvider>;
    onSetupFailure?: (error: unknown) => void;
};

export type EvalCredentialProvider = 'codex' | 'claude';

export type EvalFixturePreflightInput = {
    evalRunEnabled: boolean;
    dockerAvailable: boolean;
    requiredProviders: readonly EvalCredentialProvider[];
    availableProviders: readonly EvalCredentialProvider[];
    requireAllProviders: boolean | null;
    runtimeMode: EvalRuntimeMode | null;
    hostPort: number;
    runTimeoutMs: number;
    rebuildImage: boolean | null;
    rebuildWorkerImage: boolean | null;
    allowParallel: boolean | null;
    hostPortExplicit: boolean;
    runMarker: string | null;
    imageAvailable: boolean;
    workerImageAvailable: boolean;
    buildNetwork: string;
    baseImage: string;
    npmRegistry: string;
    workerImage: string;
    dockerSocketPath: string;
    dockerSocketAvailable: boolean;
    dockerBridgeNetwork: string;
};

export type EvalFixturePreflightResult =
    | {status: 'ready'}
    | {status: 'skip' | 'error'; reason: string};

const DEFAULT_IMAGE = 'sprout:eval';
const DEFAULT_WORKER_IMAGE = 'sprout-worker:eval';
const DEFAULT_HOST_PORT = '4310';
const DEFAULT_RUN_TIMEOUT_MS = '360000';
const DEFAULT_REBUILD_IMAGE = 'true';
const DEFAULT_ALLOW_PARALLEL = 'false';
const DEFAULT_DOCKER_BUILD_NETWORK = 'host';
const DEFAULT_DOCKER_SOCKET_PATH = '/var/run/docker.sock';
const DEFAULT_DOCKER_BRIDGE_NETWORK = 'bridge';
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
const DEFAULT_PUBLIC_BASE_IMAGE = 'node:22-bookworm-slim';

export type EvalContainerImageSelection = {
    imageRef: string;
    workerImageRef: string;
    imageId: string | null;
    workerImageId: string | null;
};

/**
 * Bind the eval-container lifecycle to a node:test suite. Returns a getter
 * because the container is materialised inside `before`. The getter throws
 * if the suite was skipped — only call it from tests that ran past their
 * own t.skip guard.
 */
export function useEvalContainer(req: SuiteRequirements = {}): {
    acquireFixture(options?: EvalFixtureAcquireOptions): Promise<EvalFixture>;
    releaseFixture(): Promise<void>;
    staticSkipReason(): string | null;
} {
    loadEvalEnv();
    let fixture: EvalFixture | null = null;
    let activeContainer: EvalContainer | null = null;
    let startingFixture: Promise<EvalFixture> | null = null;
    let removeSignalCleanup: (() => void) | null = null;

    const image = getOptionalEnv('EVAL_DOCKER_IMAGE', DEFAULT_IMAGE);
    const workerImage = getOptionalEnv('EVAL_WORKER_DOCKER_IMAGE', DEFAULT_WORKER_IMAGE);
    const hostPort = Number(getOptionalEnv('EVAL_HOST_PORT', DEFAULT_HOST_PORT));
    const runTimeoutMs = Number(getOptionalEnv('EVAL_RUN_TIMEOUT_MS', DEFAULT_RUN_TIMEOUT_MS));
    const rebuildImage = parseBooleanEnv(getOptionalEnv('EVAL_REBUILD_IMAGE', DEFAULT_REBUILD_IMAGE));
    const rebuildWorkerImage = parseBooleanEnv(
        getOptionalEnv('EVAL_REBUILD_WORKER_IMAGE', DEFAULT_REBUILD_IMAGE),
    );
    const allowParallel = parseBooleanEnv(
        getOptionalEnv('EVAL_ALLOW_PARALLEL', DEFAULT_ALLOW_PARALLEL),
    );
    const buildNetwork = getOptionalEnv('EVAL_DOCKER_BUILD_NETWORK', DEFAULT_DOCKER_BUILD_NETWORK);
    const dockerSocketPath = getOptionalEnv('EVAL_DOCKER_SOCKET', DEFAULT_DOCKER_SOCKET_PATH);
    const dockerBridgeNetwork = getOptionalEnv('EVAL_DOCKER_BRIDGE_NETWORK', DEFAULT_DOCKER_BRIDGE_NETWORK);
    const baseImage = getOptionalEnv('EVAL_BASE_IMAGE', DEFAULT_PUBLIC_BASE_IMAGE);
    const npmRegistry = getOptionalEnv('EVAL_NPM_REGISTRY', DEFAULT_NPM_REGISTRY);
    const evalRunEnabled = process.env.SPROUT_EVAL_RUN === '1';
    const dockerIsAvailable = evalRunEnabled ? dockerAvailable() : true;
    const runMarker = resolveEvalRunMarker(process.env.EVAL_RUN_MARKER);
    const capturedImageId = evalRunEnabled && allowParallel === true && dockerIsAvailable
        ? inspectEvalImageId(image)
        : null;
    const capturedWorkerImageId = evalRunEnabled && allowParallel === true && dockerIsAvailable
        ? inspectEvalImageId(workerImage)
        : null;
    const imageAvailable = !evalRunEnabled
        || allowParallel !== true
        || capturedImageId !== null;
    const workerImageAvailable = !evalRunEnabled
        || allowParallel !== true
        || capturedWorkerImageId !== null;
    const requiredProviders = collectRequiredProviders(req);
    const requireAllProviders = parseBooleanEnv(
        getOptionalEnv('EVAL_REQUIRE_ALL_PROVIDERS', 'true'),
    );
    const runtimeModeResult = getEvalRuntimeMode();
    const runtimeMode = runtimeModeResult.status === 'valid'
        ? runtimeModeResult.value
        : null;
    const codex = evalRunEnabled && requiredProviders.includes('codex')
        ? readEvalCredential('codex')
        : null;
    const claude = evalRunEnabled && requiredProviders.includes('claude')
        ? readEvalCredential('claude')
        : null;
    const availableProviders: EvalCredentialProvider[] = [];
    if (codex) availableProviders.push('codex');
    if (claude) availableProviders.push('claude');
    const preflight = evaluateEvalFixturePreflight({
        evalRunEnabled,
        dockerAvailable: dockerIsAvailable,
        requiredProviders,
        requireAllProviders,
        runtimeMode,
        availableProviders,
        hostPort,
        runTimeoutMs,
        rebuildImage,
        rebuildWorkerImage,
        allowParallel,
        hostPortExplicit: process.env.EVAL_HOST_PORT !== undefined,
        runMarker,
        imageAvailable,
        workerImageAvailable,
        buildNetwork,
        baseImage,
        npmRegistry,
        workerImage,
        dockerSocketPath,
        dockerSocketAvailable: evalRunEnabled ? existsSync(dockerSocketPath) : true,
        dockerBridgeNetwork,
    });
    if (preflight.status === 'error') {
        throw new Error(`Eval suite preflight failed: ${preflight.reason}`);
    }
    const skip = preflight.status === 'skip' ? preflight.reason : null;

    before(() => runEvalSuiteSetup(async () => {
        if (skip) return;
        if (
            requiredProviders.length > 0
            && codex === null
            && claude === null
        ) {
            throw new Error(
                'Eval suite has no usable credentials for the selected providers.',
            );
        }
        if (allowParallel !== true) {
            const built = ensureEvalImage({
                image,
                rebuild: rebuildImage ?? true,
                buildNetwork,
                baseImage,
                npmRegistry,
            });
            if (!built.ok) throw new Error(built.error ?? 'failed to build eval image');
            const workerBuilt = ensureEvalWorkerImage({
                image: workerImage,
                rebuild: rebuildWorkerImage ?? true,
                buildNetwork,
            });
            if (!workerBuilt.ok) throw new Error(workerBuilt.error ?? 'failed to build eval worker image');
        }
    }, req.onSetupFailure));

    after(async () => {
        try {
            await stopActiveFixture();
        } finally {
            disposeFallbackDockerConfig();
        }
    });

    const stopActiveFixture = createRetryableCleanup(
        () => activeContainer,
        async (container) => {
            if (fixture?.container === container) fixture = null;
            await container.stop();
        },
        (container) => {
            if (activeContainer !== container) return;
            activeContainer = null;
            removeSignalCleanup?.();
            removeSignalCleanup = null;
        },
    );

    const startFixture = async (options: EvalFixtureAcquireOptions): Promise<EvalFixture> => {
        const imageSelection = resolveEvalContainerImageSelection({
            allowParallel: allowParallel === true,
            image,
            workerImage,
            capturedImageId,
            capturedWorkerImageId,
        });
        const container = await startEvalContainer({
            image: imageSelection.imageRef,
            workerImage: imageSelection.workerImageRef,
            hostPort,
            dockerSocketPath,
            dockerBridgeNetwork,
            allowParallel: allowParallel === true,
            ...(options.contextCompaction === undefined
                ? {}
                : {contextCompaction: options.contextCompaction}),
        });
        activeContainer = container;
        removeSignalCleanup = container.removeSignalCleanup;
        const activeRuntimeMode = runtimeMode ?? 'configured';
        return runEvalFixtureSetup(async () => {
            const nextFixture: EvalFixture = {
                container,
                imageId: imageSelection.imageId ?? inspectEvalImageId(image),
                workerImageId: imageSelection.workerImageId ?? inspectEvalImageId(workerImage),
                runTimeoutMs,
                runtimeMode: activeRuntimeMode,
                codex,
                claude,
            };
            for (const request of buildEvalCredentialSeedRequests(activeRuntimeMode, codex, claude)) {
                await postEvalCredentials(container.baseUrl, request, runTimeoutMs);
            }
            if (activeContainer !== container) {
                throw new Error('eval fixture was released during setup');
            }
            fixture = nextFixture;
            return nextFixture;
        }, stopActiveFixture);
    };

    return {
        staticSkipReason(): string | null {
            return skip;
        },
        async acquireFixture(options: EvalFixtureAcquireOptions = {}): Promise<EvalFixture> {
            if (skip) {
                throw new Error('eval fixture is unavailable for a skipped suite');
            }
            if (fixture) return fixture;
            if (startingFixture) return startingFixture;
            if (activeContainer !== null) {
                await stopActiveFixture();
                if (fixture) return fixture;
                if (startingFixture) return startingFixture;
            }
            startingFixture = startFixture(options).finally(() => {
                startingFixture = null;
            });
            return startingFixture;
        },
        releaseFixture(): Promise<void> {
            return stopActiveFixture();
        },
    };
}

export async function runEvalSuiteSetup(
    setup: () => Promise<void>,
    onSetupFailure?: (error: unknown) => void,
): Promise<void> {
    try {
        await setup();
    } catch (error) {
        try {
            onSetupFailure?.(error);
        } catch {}
        throw error;
    }
}

export async function runEvalFixtureSetup<T>(
    setup: () => Promise<T>,
    cleanup: () => Promise<void>,
): Promise<T> {
    try {
        return await setup();
    } catch (setupError) {
        try {
            await cleanup();
        } catch (cleanupError) {
            throw new Error(
                `eval fixture setup failed: ${formatUnknownError(setupError)}\n`
                + `eval fixture cleanup failed: ${formatUnknownError(cleanupError)}`,
            );
        }
        throw setupError;
    }
}

export function buildEvalCredentialSeedRequests(
    runtimeMode: EvalRuntimeMode,
    codex: LlmCredential | null,
    claude: LlmCredential | null,
): EvalCredentialSeedRequest[] {
    const requests: EvalCredentialSeedRequest[] = [];
    if (codex !== null) {
        requests.push({
            provider: 'codex',
            runtimeMode,
            ...codex,
        });
    }
    if (claude !== null) {
        requests.push({
            provider: 'claude',
            runtimeMode,
            ...claude,
        });
    }
    return requests;
}

export function evaluateEvalFixturePreflight(input: EvalFixturePreflightInput): EvalFixturePreflightResult {
    if (!input.evalRunEnabled) {
        return {
            status: 'skip',
            reason: 'set SPROUT_EVAL_RUN=1 to opt into the docker eval suite (npm run test:eval does this)',
        };
    }
    if (!input.dockerAvailable) {
        return {status: 'error', reason: 'docker binary not on PATH'};
    }
    if (input.requireAllProviders === null) {
        return {
            status: 'error',
            reason: 'EVAL_REQUIRE_ALL_PROVIDERS must be "true" or "false"',
        };
    }
    if (input.runtimeMode === null) {
        return {
            status: 'error',
            reason: 'EVAL_RUNTIME_MODE must be exactly "configured" or "agent"',
        };
    }
    const available = new Set(input.availableProviders);
    const missingProviders = input.requiredProviders.filter((provider) => !available.has(provider));
    if (input.requiredProviders.length > 0 && available.size === 0) {
        return {
            status: 'error',
            reason: missingCredentialReason(input.requiredProviders, true),
        };
    }
    if (missingProviders.length > 0 && input.requireAllProviders) {
        return {
            status: 'error',
            reason: missingCredentialReason(missingProviders, false),
        };
    }
    if (!Number.isInteger(input.hostPort) || input.hostPort <= 0) {
        return {status: 'error', reason: `EVAL_HOST_PORT must be a positive integer, got "${input.hostPort}"`};
    }
    if (!Number.isInteger(input.runTimeoutMs) || input.runTimeoutMs <= 0) {
        return {
            status: 'error',
            reason: `EVAL_RUN_TIMEOUT_MS must be a positive integer, got "${input.runTimeoutMs}"`,
        };
    }
    if (input.rebuildImage === null) {
        return {status: 'error', reason: 'EVAL_REBUILD_IMAGE must be "true" or "false"'};
    }
    if (input.rebuildWorkerImage === null) {
        return {status: 'error', reason: 'EVAL_REBUILD_WORKER_IMAGE must be "true" or "false"'};
    }
    if (input.allowParallel === null) {
        return {status: 'error', reason: 'EVAL_ALLOW_PARALLEL must be "true" or "false"'};
    }
    if (input.allowParallel) {
        if (!input.hostPortExplicit) {
            return {
                status: 'error',
                reason: 'parallel eval requires an explicit unique EVAL_HOST_PORT per lane',
            };
        }
        if (input.runMarker === null) {
            return {
                status: 'error',
                reason: 'parallel eval requires a valid unique EVAL_RUN_MARKER per lane',
            };
        }
        if (input.rebuildImage || input.rebuildWorkerImage) {
            return {
                status: 'error',
                reason: 'parallel eval requires EVAL_REBUILD_IMAGE=false and '
                    + 'EVAL_REBUILD_WORKER_IMAGE=false',
            };
        }
        if (!input.imageAvailable || !input.workerImageAvailable) {
            return {
                status: 'error',
                reason: 'parallel eval requires prebuilt EVAL_DOCKER_IMAGE and '
                    + 'EVAL_WORKER_DOCKER_IMAGE tags',
            };
        }
    }
    if (input.buildNetwork.length === 0) {
        return {status: 'error', reason: 'EVAL_DOCKER_BUILD_NETWORK must not be empty'};
    }
    if (input.workerImage.length === 0) {
        return {status: 'error', reason: 'EVAL_WORKER_DOCKER_IMAGE must not be empty'};
    }
    if (input.dockerSocketPath.length === 0) {
        return {status: 'error', reason: 'EVAL_DOCKER_SOCKET must not be empty'};
    }
    if (!input.dockerSocketAvailable) {
        return {status: 'error', reason: `eval docker socket not found: ${input.dockerSocketPath}`};
    }
    if (input.dockerBridgeNetwork.length === 0) {
        return {status: 'error', reason: 'EVAL_DOCKER_BRIDGE_NETWORK must not be empty'};
    }
    if (input.baseImage.length === 0) {
        return {status: 'error', reason: 'EVAL_BASE_IMAGE must not be empty'};
    }
    if (input.npmRegistry.length === 0) {
        return {status: 'error', reason: 'EVAL_NPM_REGISTRY must not be empty'};
    }
    return {status: 'ready'};
}

export function resolveEvalContainerImageSelection(input: Readonly<{
    allowParallel: boolean;
    image: string;
    workerImage: string;
    capturedImageId: string | null;
    capturedWorkerImageId: string | null;
}>): EvalContainerImageSelection {
    if (!input.allowParallel) {
        return {
            imageRef: input.image,
            workerImageRef: input.workerImage,
            imageId: null,
            workerImageId: null,
        };
    }
    if (input.capturedImageId === null || input.capturedWorkerImageId === null) {
        throw new Error(
            'parallel eval image selection requires captured immutable app and worker image IDs',
        );
    }
    return {
        imageRef: input.capturedImageId,
        workerImageRef: input.capturedWorkerImageId,
        imageId: input.capturedImageId,
        workerImageId: input.capturedWorkerImageId,
    };
}

function collectRequiredProviders(req: SuiteRequirements): EvalCredentialProvider[] {
    const required = new Set<EvalCredentialProvider>(req.requireAllOf ?? []);
    if (req.requireCodexToken) required.add('codex');
    if (req.requireClaudeToken) required.add('claude');
    return [...required];
}

function formatUnknownError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function readEvalCredential(provider: EvalCredentialProvider): LlmCredential | null {
    const result = getEvalApiKey(provider);
    if (result.status === 'missing') return null;
    if (result.status === 'invalid') {
        throw new Error(`Eval suite preflight failed: ${result.reason}`);
    }
    return {
        credentialKind: provider === 'codex' ? 'openai_api_key' : 'anthropic_api_key',
        accessToken: result.value,
    };
}

function missingCredentialReason(
    providers: readonly EvalCredentialProvider[],
    allRequired: boolean,
): string {
    const subject = allRequired
        ? `credentials unavailable for all required providers: ${providers.join(', ')}`
        : `credentials unavailable for required provider(s): ${providers.join(', ')}`;
    return `${subject}; set ${providers.map((provider) => EVAL_API_KEY_ENV[provider]).join(' and ')}`;
}

function parseBooleanEnv(value: string): boolean | null {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    return null;
}

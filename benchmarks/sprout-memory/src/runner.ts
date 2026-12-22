import fs from 'node:fs';
import path from 'node:path';
import {loadCodexCredentialSeed} from '../../shared/src/credentials';
import {resolveImageId} from '../../shared/src/docker';
import {fingerprintOf, sha256Hex} from '../../shared/src/fingerprint';
import {FormationJobWatcher} from '../../shared/src/formation';
import type {ManagedServer} from '../../shared/src/managed-server';
import {
    ACCESS_STAMP_FIELDS,
    diffMemorySnapshots,
    snapshotDigest,
    type MemorySnapshot,
    type MemorySnapshotDiff,
} from '../../shared/src/snapshot';
import {SproutHttpClient} from '../../shared/src/sprout-client';
import type {
    BenchChannelEventResponse,
    EvalConversationReplayResponse,
    EvalFormationResponse,
    EvalRunResponse,
    EvalTrace,
} from '../../shared/src/sprout-contracts';
import {ArtifactStore} from './artifacts';
import {
    evaluateCheck,
    layerStatus,
    type CheckContext,
    type CheckResult,
    type LayerResult,
    type ResolvedRef,
} from './checks';
import {classifyCaseOutcome} from './classification';
import {
    ADAPTER_SCHEMA_VERSION,
    ARTIFACT_SCHEMA_VERSION,
    CaseCheckpointSchema,
    ContractFlagsSchema,
    LayerResultSchema,
    ModelBindingsSchema,
    OpaqueRecordedCheckpointSchema,
    type BenchmarkCase,
    type CaseCheckpoint,
    type CaseId,
    type Check,
    type ContractFlags,
    type EvaluationLayer,
    type ModelBindings,
    type RetrievalProfile,
    type RunManifest,
} from './contracts';
import {loadValidFixtureDataset, type LoadedFixture} from './fixtures';
import {runJudgeCheck, type JudgeRun} from './judge';
import {buildRunManifest} from './manifest';
import {
    assertFormationModelBindings,
    assertRunModelBinding,
} from './model-verification';
import {mintPrincipals, requirePrincipal, type MintedPrincipal} from './principals';
import {
    anchoredRecallRefs,
    answerTokenUsage,
    classifyCalibration,
    formationTokenUsage,
    mergeProbeLayers,
    probeMetrics,
    resolveProbeAgent,
    sessionKeyFor,
    strictPassedFrom,
    toolCallSummaries,
    type ProbeResult,
} from './probes';
import {renderReportJson, renderStandaloneHtmlReport} from './report';
import {buildReplayTurns, type ReplayTurnMessage} from './replay';
import {resolveServerEnv, startBenchServer} from './server';
import {caseKeyOf, selectTierFixtures, trialCountForTier, type BenchmarkTier} from './tiers';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:3100';
export const DEFAULT_TIMEOUT_MS = 300_000;
export const DATASET_NAME = 'sprout-memory-smoke';
export const DATASET_VOCABULARY = 'synthetic' as const;

const LAYERS: readonly EvaluationLayer[] = ['answer', 'memory', 'longitudinal', 'efficiency'];
const DRAIN_TRIGGER_KINDS: readonly string[] = ['formation_no_add', 'memory_unchanged'];
const RETIRED_FORMATION_ADMISSION_REASONS = new Set([
    'short_turn',
    'user_daily_cap',
    'team_hourly_cap',
]);

export type RunOptions = {
    tier: BenchmarkTier;
    profile: RetrievalProfile;
    casesDir: string;
    artifactsRoot: string;
    outputName: string;
    caseIds: readonly string[];
    trials?: number;
    serverUrl?: string;
    image: string;
    build: boolean;
    resume: boolean;
    dryRun: boolean;
    timeoutMs: number;
    benchmarkRoot?: string;
    runId?: string;
};

export type PlanCell = {
    caseId: CaseId;
    caseKey: string;
    direction: number;
    profile: RetrievalProfile;
    trial: number;
    agent: string;
    principals: Array<{id: string; userId: string; teamId: string}>;
};

export type ManifestIdentity = {
    schemaVersion: number;
    adapterSchemaVersion: number;
    tier: BenchmarkTier;
    retrievalProfile: RetrievalProfile;
    provider: 'codex';
    image: string;
    dataset: RunManifest['dataset'];
    contractFlags: ContractFlags;
    models: ModelBindings;
};

export type RunPlan = {
    runId: string;
    tier: BenchmarkTier;
    profile: RetrievalProfile;
    caseIds: CaseId[];
    skippedCaseIds: CaseId[];
    cells: PlanCell[];
    env: Record<string, string>;
    dataset: RunManifest['dataset'];
    manifestIdentity: ManifestIdentity;
    manifestIdentityFingerprint: string;
};

export type RunSummary = {
    manifest: RunManifest;
    checkpoints: CaseCheckpoint[];
    gateFailures: number;
    skipped: CaseId[];
    reportHtml: string;
    reportJson: string;
};

export function resolveBenchmarkRoot(from: string = __dirname): string {
    let current = path.resolve(from);
    for (let depth = 0; depth < 6; depth += 1) {
        if (fs.existsSync(path.join(current, 'contract-flags.json'))) return current;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    throw new Error(`Could not locate the benchmark root (contract-flags.json) above ${from}`);
}

export function resolveRepositoryRoot(benchmarkRoot: string): string {
    return path.resolve(benchmarkRoot, '..', '..');
}

export function loadContractFlags(benchmarkRoot: string): ContractFlags {
    return ContractFlagsSchema.parse(readJson(path.join(benchmarkRoot, 'contract-flags.json')));
}

export function loadModelBindings(benchmarkRoot: string): ModelBindings {
    return ModelBindingsSchema.parse(readJson(path.join(benchmarkRoot, 'models.json')));
}

export function resolveRunPlan(options: RunOptions): RunPlan {
    const benchmarkRoot = options.benchmarkRoot ?? resolveBenchmarkRoot();
    const dataset = loadValidFixtureDataset(path.resolve(options.casesDir));
    const selected = selectTierFixtures({
        fixtures: dataset.fixtures,
        tier: options.tier,
        caseIds: options.caseIds,
    });
    const supported = selected.filter(({fixture}) => fixture.profiles.includes(options.profile));
    if (supported.length === 0) {
        throw new Error(
            `No ${options.tier}-tier case declares the ${options.profile} retrieval profile`,
        );
    }
    const runId = options.runId ?? options.outputName;
    const cells = supported.flatMap(({fixture}) => {
        const trials = options.trials ?? trialCountForTier(options.tier, fixture.trials);
        return Array.from({length: trials}, (_unused, index) => planCell({
            fixture,
            profile: options.profile,
            trial: index + 1,
            runId,
        }));
    });
    const datasetIdentity: RunManifest['dataset'] = {
        name: DATASET_NAME,
        vocabulary: DATASET_VOCABULARY,
        sha256: dataset.sha256,
        fixtureCount: supported.length,
        caseIds: supported.map(({fixture}) => fixture.id),
    };
    const models = loadModelBindings(benchmarkRoot);
    const manifestIdentity: ManifestIdentity = {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        adapterSchemaVersion: ADAPTER_SCHEMA_VERSION,
        tier: options.tier,
        retrievalProfile: options.profile,
        provider: 'codex',
        image: options.image,
        dataset: datasetIdentity,
        contractFlags: loadContractFlags(benchmarkRoot),
        models,
    };
    return {
        runId,
        tier: options.tier,
        profile: options.profile,
        caseIds: supported.map(({fixture}) => fixture.id),
        skippedCaseIds: selected
            .filter(({fixture}) => !fixture.profiles.includes(options.profile))
            .map(({fixture}) => fixture.id),
        cells,
        env: resolveServerEnv(options.profile, models),
        dataset: datasetIdentity,
        manifestIdentity,
        manifestIdentityFingerprint: fingerprintOf(manifestIdentity),
    };
}

function planCell(options: {
    fixture: BenchmarkCase;
    profile: RetrievalProfile;
    trial: number;
    runId: string;
}): PlanCell {
    const principals = mintPrincipals({
        runId: options.runId,
        caseId: options.fixture.id,
        trial: options.trial,
        principals: options.fixture.principals,
    });
    return {
        caseId: options.fixture.id,
        caseKey: caseKeyOf(options.fixture.id),
        direction: options.fixture.direction,
        profile: options.profile,
        trial: options.trial,
        agent: options.fixture.agent,
        principals: [...principals.values()].map((principal) => ({
            id: principal.id,
            userId: principal.userId,
            teamId: principal.teamId,
        })),
    };
}

export async function executeRun(options: RunOptions): Promise<RunSummary> {
    const benchmarkRoot = options.benchmarkRoot ?? resolveBenchmarkRoot();
    const repositoryRoot = resolveRepositoryRoot(benchmarkRoot);
    const plan = resolveRunPlan({...options, benchmarkRoot});
    const dataset = loadValidFixtureDataset(path.resolve(options.casesDir));
    const fixtures = new Map(dataset.fixtures.map(({fixture}) => [caseKeyOf(fixture.id), fixture]));
    const credentials = loadCodexCredentialSeed();

    let server: ManagedServer | null = null;
    const baseUrl = options.serverUrl ?? DEFAULT_BASE_URL;
    if (options.serverUrl === undefined) {
        server = await startBenchServer({
            repositoryRoot,
            profile: options.profile,
            baseUrl,
            image: options.image,
            models: plan.manifestIdentity.models,
        });
    }
    try {
        const client = new SproutHttpClient({baseUrl, timeoutMs: options.timeoutMs});
        await client.seedCredentials(credentials);
        const sprout = await resolveImageIdentity({
            image: options.image,
            managed: server,
            baseUrl,
            benchmarkRoot,
        });
        const startedAt = new Date().toISOString();
        const manifest = buildRunManifest({
            runId: plan.runId,
            startedAt,
            completedAt: null,
            tier: plan.tier,
            retrievalProfile: plan.profile,
            dataset: plan.dataset,
            sprout,
            contractFlags: plan.manifestIdentity.contractFlags,
            models: plan.manifestIdentity.models,
        });
        const store = new ArtifactStore(path.resolve(options.artifactsRoot), options.outputName);
        store.saveManifest(manifest);

        const checkpoints: CaseCheckpoint[] = [];
        const skipped: CaseId[] = [];
        for (const cell of plan.cells) {
            const fixture = fixtures.get(cell.caseKey);
            if (fixture === undefined) throw new Error(`Fixture ${cell.caseKey} disappeared mid-run`);
            if (fixture.kind !== 'scenario') {
                skipped.push(fixture.id);
                continue;
            }
            if (options.resume) {
                const existing = store.loadCheckpoint({
                    caseId: cell.caseId,
                    profile: cell.profile,
                    trial: cell.trial,
                    runFingerprint: manifest.runFingerprint,
                });
                if (existing !== null && existing.status === 'completed' && existing.error === null) {
                    checkpoints.push(existing);
                    continue;
                }
            }
            const checkpoint = await executeCaseTrial({
                fixture,
                cell,
                client,
                store,
                manifest,
                timeoutMs: options.timeoutMs,
            });
            checkpoints.push(checkpoint);
        }

        const completed = buildRunManifest({
            runId: plan.runId,
            startedAt,
            completedAt: new Date().toISOString(),
            tier: plan.tier,
            retrievalProfile: plan.profile,
            dataset: plan.dataset,
            sprout,
            contractFlags: plan.manifestIdentity.contractFlags,
            models: plan.manifestIdentity.models,
        });
        store.saveManifest(completed);
        const reportHtml = store.writeHtmlReport(
            renderStandaloneHtmlReport({manifest: completed, checkpoints}),
        );
        const reportJson = store.writeJsonReport(
            renderReportJson({manifest: completed, checkpoints}),
        );
        return {
            manifest: completed,
            checkpoints,
            gateFailures: checkpoints.filter((checkpoint) =>
                checkpoint.classification === 'failed'
                || checkpoint.classification === 'stale_expected_red').length,
            skipped,
            reportHtml,
            reportJson,
        };
    } finally {
        if (server !== null) await server.stop();
    }
}

async function resolveImageIdentity(options: {
    image: string;
    managed: ManagedServer | null;
    baseUrl: string;
    benchmarkRoot: string;
}): Promise<RunManifest['sprout']> {
    const imageId = options.managed !== null
        ? options.managed.imageId
        : await resolveImageId(options.image).catch(() => `attached:${options.baseUrl}`);
    const digest = /^sha256:[a-f0-9]{64}$/u.test(imageId)
        ? imageId.slice('sha256:'.length)
        : sha256Hex(imageId);
    return {
        image: options.image,
        imageId,
        imageDigest: digest,
        agentOverlayDigest: agentOverlayDigest(options.benchmarkRoot),
    };
}

export function agentOverlayDigest(benchmarkRoot: string): string {
    const root = path.join(benchmarkRoot, 'overlay', 'agents');
    if (!fs.existsSync(root)) return sha256Hex('[]');
    const listing: Array<{path: string; sha256: string}> = [];
    const visit = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, {withFileTypes: true}).sort((left, right) =>
            left.name.localeCompare(right.name))) {
            const resolved = path.join(directory, entry.name);
            if (entry.isDirectory()) visit(resolved);
            else if (entry.isFile()) {
                listing.push({
                    path: path.relative(root, resolved),
                    sha256: sha256Hex(fs.readFileSync(resolved, 'utf8')),
                });
            }
        }
    };
    visit(root);
    return fingerprintOf(listing);
}

type ScenarioFixture = Extract<BenchmarkCase, {kind: 'scenario'}>;

type CaseTrialInput = {
    fixture: ScenarioFixture;
    cell: PlanCell;
    client: SproutHttpClient;
    store: ArtifactStore;
    manifest: RunManifest;
    timeoutMs: number;
};

async function executeCaseTrial(input: CaseTrialInput): Promise<CaseCheckpoint> {
    const startedAt = new Date().toISOString();
    const principals = mintPrincipals({
        runId: input.manifest.runId,
        caseId: input.fixture.id,
        trial: input.cell.trial,
        principals: input.fixture.principals,
    });
    const state: MutableCheckpoint = {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        runFingerprint: input.manifest.runFingerprint,
        caseId: input.fixture.id,
        direction: input.fixture.direction,
        agent: input.fixture.agent,
        retrievalProfile: input.cell.profile,
        trial: input.cell.trial,
        status: 'running',
        startedAt,
        updatedAt: startedAt,
        completedAt: null,
        cursor: {replayMessageIds: [], probeIds: []},
        recordedCheckpoints: [],
        turns: [],
        snapshots: [],
        memoryStates: [],
        probes: [],
        layers: [],
        strictPassed: null,
        classification: null,
        expectedRed: input.fixture.expectedRed ?? null,
        expectedRedTargets: input.fixture.expectedRedTargets ?? [],
        error: null,
    };
    const refs = new Map<string, ResolvedRef>();
    const aliases = new Map<string, string>();
    const continuationHeads = new ContinuationHeads();
    try {
        await input.client.provisionConversationAuthors({
            authors: [...principals.values()].map((principal) => ({
                userId: principal.userId,
                teamId: principal.teamId,
                displayName: principal.displayName,
                timezone: principal.timezone,
                admin: principal.admin,
                identities: principal.identities,
            })),
        });
        if (input.fixture.seed !== undefined) {
            await seedGraph({input, principals, refs, aliases, state});
        } else {
            await replayConversation({
                input,
                principals,
                aliases,
                state,
                continuationHeads,
            });
        }
        for (const probe of input.fixture.probes) {
            const result = await executeProbe({
                input,
                probe,
                principals,
                refs,
                aliases,
                state,
                continuationHeads,
            });
            state.probes.push(result);
            state.cursor.probeIds.push(probe.id);
            state.layers = mergeProbeLayers(state.probes);
            persist(input.store, state);
        }
        state.layers = mergeProbeLayers(state.probes);
        state.strictPassed = strictPassedFrom(state.layers);
        state.classification = classifyCaseOutcome({
            outcome: state.strictPassed ? 'passed' : 'failed',
            ...(input.fixture.expectedRed === undefined ? {} : {
                expectedRed: input.fixture.expectedRed,
                expectedRedTargets: input.fixture.expectedRedTargets,
                checks: state.probes.flatMap((probe) => probe.layers.flatMap((layer) =>
                    layer.checks.map((check, checkIndex) => ({
                        probe: probe.probeId,
                        layer: layer.layer,
                        checkIndex,
                        kind: check.kind,
                        status: check.status,
                    })))),
            }),
            contractFlags: input.manifest.contractFlags,
        });
        state.status = 'completed';
        state.completedAt = new Date().toISOString();
    } catch (error) {
        state.status = 'failed';
        state.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        state.strictPassed = false;
        state.classification = classifyCaseOutcome({
            outcome: 'error',
            ...(input.fixture.expectedRed === undefined ? {} : {expectedRed: input.fixture.expectedRed}),
            contractFlags: input.manifest.contractFlags,
        });
    }
    return persist(input.store, state);
}

type MutableCheckpoint = {
    schemaVersion: typeof ARTIFACT_SCHEMA_VERSION;
    runFingerprint: string;
    caseId: CaseId;
    direction: number;
    agent: string;
    retrievalProfile: RetrievalProfile;
    trial: number;
    status: CaseCheckpoint['status'];
    startedAt: string;
    updatedAt: string;
    completedAt: string | null;
    cursor: {replayMessageIds: string[]; probeIds: string[]};
    recordedCheckpoints: CaseCheckpoint['recordedCheckpoints'][number][];
    turns: CaseCheckpoint['turns'][number][];
    snapshots: CaseCheckpoint['snapshots'][number][];
    memoryStates: CaseCheckpoint['memoryStates'][number][];
    probes: ProbeResult[];
    layers: LayerResult[];
    strictPassed: boolean | null;
    classification: CaseCheckpoint['classification'];
    expectedRed: CaseCheckpoint['expectedRed'];
    expectedRedTargets: CaseCheckpoint['expectedRedTargets'];
    error: string | null;
};

function persist(store: ArtifactStore, state: MutableCheckpoint): CaseCheckpoint {
    state.updatedAt = new Date().toISOString();
    const checkpoint = CaseCheckpointSchema.parse(state);
    store.saveCheckpoint(checkpoint);
    return checkpoint;
}

/**
 * A seed batch has no principal of its own in the fixture contract, so the batch id
 * selects one: a batch id whose first segment names a case principal seeds that
 * principal's team graph, and every other batch seeds the case's first principal.
 */
export function principalForSeedBatch(
    batchId: string,
    principals: ReadonlyMap<string, MintedPrincipal>,
): MintedPrincipal {
    const [head] = batchId.split(/[^A-Za-z0-9]+/u);
    if (head !== undefined) {
        const matched = principals.get(head);
        if (matched !== undefined) return matched;
    }
    const first = [...principals.values()][0];
    if (first === undefined) throw new Error('A case must declare at least one principal');
    return first;
}

async function seedGraph(options: {
    input: CaseTrialInput;
    principals: ReadonlyMap<string, MintedPrincipal>;
    refs: Map<string, ResolvedRef>;
    aliases: Map<string, string>;
    state: MutableCheckpoint;
}): Promise<void> {
    const batches = options.input.fixture.seed?.batches ?? [];
    for (const batch of batches) {
        const principal = principalForSeedBatch(batch.id, options.principals);
        const snapshotBefore = await options.input.client.benchSnapshot({
            principal: {userId: principal.userId, teamId: principal.teamId},
        });
        const response = await options.input.client.benchSeed({
            principal: {userId: principal.userId, teamId: principal.teamId},
            agentName: options.input.fixture.agent,
            batch: {
                id: batch.id,
                nodes: batch.nodes.map((node) => ({
                    ref: node.ref,
                    entity: node.entity,
                    data: node.data,
                    system: node.system,
                    ...(node.bindPrincipal === undefined ? {} : {
                        principalUserId: requirePrincipal(
                            options.principals,
                            node.bindPrincipal,
                        ).userId,
                    }),
                })),
                relations: batch.relations.map((relation) => ({
                    ...(relation.ref === undefined ? {} : {ref: relation.ref}),
                    type: relation.type,
                    from: {ref: relation.from},
                    to: {ref: relation.to},
                    ...(relation.data === undefined ? {} : {data: relation.data}),
                })),
                tombstones: batch.tombstones,
            },
        });
        for (const node of response.nodes) {
            options.refs.set(node.ref, {entity: node.entity, id: node.id});
        }
        if (batch.captureRecordedCheckpointAs !== undefined) {
            const value = parseRecordedCheckpoint(response.recordedCheckpoint, batch.id);
            options.aliases.set(batch.captureRecordedCheckpointAs, value);
            options.state.recordedCheckpoints.push({
                alias: batch.captureRecordedCheckpointAs,
                value,
                capturedAfter: {kind: 'seed_batch', ref: batch.id},
                capturedAt: new Date().toISOString(),
            });
        }
        const snapshot = await options.input.client.benchSnapshot({
            principal: {userId: principal.userId, teamId: principal.teamId},
        });
        const diff = diffMemorySnapshots(snapshotBefore, snapshot, {
            ignoreSystemFields: ACCESS_STAMP_FIELDS,
        });
        options.state.snapshots.push(snapshotRecord(
            {kind: 'seed_batch', ref: batch.id},
            snapshot,
            diff,
        ));
        updateMemoryState(options.state, principal, snapshot);
        persist(options.input.store, options.state);
    }
}

function snapshotRecord(
    after: {kind: 'seed_batch' | 'replay_message' | 'probe'; ref: string},
    snapshot: MemorySnapshot,
    diff: MemorySnapshotDiff,
): CaseCheckpoint['snapshots'][number] {
    return {
        after,
        sha256: snapshotDigest(snapshot, {ignoreSystemFields: ACCESS_STAMP_FIELDS}),
        entityCount: snapshot.counts.nodes,
        relationCount: snapshot.counts.relations,
        tombstoneCount: snapshot.counts.tombstones,
        recordedCheckpoint: snapshot.recordedCheckpoint,
        changes: artifactChanges(diff),
    };
}

function updateMemoryState(
    state: MutableCheckpoint,
    principal: MintedPrincipal,
    snapshot: MemorySnapshot,
): void {
    const next = {
        principalId: principal.id,
        userId: principal.userId,
        teamId: principal.teamId,
        snapshot,
    };
    const index = state.memoryStates.findIndex((item) => item.teamId === principal.teamId);
    if (index === -1) state.memoryStates.push(next);
    else state.memoryStates[index] = next;
}

export type ContinuationHeadCoordinates = Readonly<{
    principalUserId: string;
    agentName: string;
    sessionKey: string;
}>;

export class ContinuationHeads {
    private readonly heads = new Map<string, string>();

    get(coordinates: ContinuationHeadCoordinates): string | undefined {
        return this.heads.get(continuationHeadKey(coordinates));
    }

    set(coordinates: ContinuationHeadCoordinates, continuationId: string): void {
        this.heads.set(continuationHeadKey(coordinates), continuationId);
    }
}

export function resolveProbeContinuationPlan(input: Readonly<{
    session: 'same' | 'fresh';
    completedProbeCount: number;
    principalUserId: string;
    agentName: string;
    continuationHeads: ContinuationHeads;
}>): Readonly<{sessionKey: string; sourceContinuationId?: string}> {
    const sessionKey = sessionKeyFor(
        input.session === 'same' ? 0 : input.completedProbeCount + 1,
    );
    if (input.session === 'fresh') return {sessionKey};
    const sourceContinuationId = input.continuationHeads.get({
        principalUserId: input.principalUserId,
        agentName: input.agentName,
        sessionKey,
    });
    return sourceContinuationId === undefined
        ? {sessionKey}
        : {sessionKey, sourceContinuationId};
}

export function boundedPriorSharedChannelHistory(
    messages: readonly ReplayTurnMessage[],
    maxMessages: number = 64,
): ReplayTurnMessage[] {
    if (!Number.isInteger(maxMessages) || maxMessages < 0) {
        throw new Error('Shared channel history limit must be a non-negative integer.');
    }
    return messages.slice(Math.max(0, messages.length - maxMessages));
}

function continuationHeadKey(coordinates: ContinuationHeadCoordinates): string {
    return JSON.stringify([
        coordinates.principalUserId,
        coordinates.agentName,
        coordinates.sessionKey,
    ]);
}

function sharedChannelHistoryKey(
    sourceSessionId: string,
    teamId: string,
    channel: ReplayTurnMessage['channel'],
): string | null {
    if (channel === undefined) return null;
    return JSON.stringify([
        sourceSessionId,
        teamId,
        channel.provider,
        channel.channelId,
        channel.threadId ?? null,
    ]);
}

async function replayConversation(options: {
    input: CaseTrialInput;
    principals: ReadonlyMap<string, MintedPrincipal>;
    aliases: Map<string, string>;
    state: MutableCheckpoint;
    continuationHeads: ContinuationHeads;
}): Promise<void> {
    const messages = options.input.fixture.replay?.messages ?? [];
    const sharedChannelHistory = new Map<string, ReplayTurnMessage[]>();
    const watcher = new FormationJobWatcher(options.input.client);
    for (const turn of buildReplayTurns(messages)) {
        const activeMessage = [...turn.messages].reverse().find((message) => message.role === 'user');
        const principal = requirePrincipal(
            options.principals,
            activeMessage?.principal ?? options.input.fixture.principals[0]?.id ?? '',
        );
        assertTurnAuthorsShareTeam(turn.turnId, turn.messages, options.principals, principal.teamId);
        const snapshotBefore = await options.input.client.benchSnapshot({
            principal: {userId: principal.userId, teamId: principal.teamId},
        });
        const sessionKey = sessionKeyFor(turn.sessionNumber - 1);
        const headCoordinates = {
            principalUserId: principal.userId,
            agentName: options.input.fixture.agent,
            sessionKey,
        };
        const sourceContinuationId = options.continuationHeads.get(headCoordinates);
        const channel = turn.messages[0]?.channel;
        const historyKey = sharedChannelHistoryKey(turn.session, principal.teamId, channel);
        const priorMessages = sourceContinuationId === undefined && historyKey !== null
            ? boundedPriorSharedChannelHistory(sharedChannelHistory.get(historyKey) ?? [])
            : [];
        let response: EvalConversationReplayResponse;
        if (channel === undefined) {
            response = await options.input.client.replayTurn({
                agentName: options.input.fixture.agent,
                sourceType: 'sprout-memory',
                provider: 'codex',
                runtimeMode: 'configured',
                credentialKind: 'openai_api_key',
                principal: {userId: principal.userId, teamId: principal.teamId},
                sessionKey,
                sourceSessionId: turn.session,
                turnId: turn.turnId,
                completion: {mode: 'importedAssistant'},
                ...(sourceContinuationId === undefined ? {} : {sourceContinuationId}),
                messages: turn.messages.map((message) => ({
                    messageId: message.id,
                    role: message.role,
                    ...(message.principal === undefined ? {} : {
                        authorUserId: requirePrincipal(options.principals, message.principal).userId,
                    }),
                    content: message.content,
                    observedAt: message.observedAt,
                    sessionNumber: message.sessionNumber,
                    messageNumber: message.messageNumber,
                })),
            });
        } else {
            const channelResponse = await options.input.client.benchChannelEvent({
                principal: {userId: principal.userId, teamId: principal.teamId},
                agentName: options.input.fixture.agent,
                sessionKey,
                sourceSessionId: turn.session,
                turnId: turn.turnId,
                sessionNumber: turn.sessionNumber,
                ...(sourceContinuationId === undefined ? {} : {sourceContinuationId}),
                channel,
                ...(priorMessages.length === 0 ? {} : {
                    priorMessages: priorMessages.map((message) => ({
                        id: message.id,
                        role: message.role,
                        ...(message.principal === undefined ? {} : {
                            authorUserId: requirePrincipal(
                                options.principals,
                                message.principal,
                            ).userId,
                        }),
                        content: message.content,
                        observedAt: message.observedAt,
                        messageNumber: message.messageNumber,
                    })),
                }),
                messages: turn.messages.map((message) => ({
                    id: message.id,
                    role: message.role,
                    ...(message.principal === undefined ? {} : {
                        authorUserId: requirePrincipal(options.principals, message.principal).userId,
                    }),
                    content: message.content,
                    observedAt: message.observedAt,
                    messageNumber: message.messageNumber,
                })),
            });
            assertBoundChannelResponse(channel, channelResponse);
            response = channelResponse;
        }
        options.continuationHeads.set(headCoordinates, response.continuationId);
        if (historyKey !== null) {
            sharedChannelHistory.set(
                historyKey,
                boundedPriorSharedChannelHistory([
                    ...(sharedChannelHistory.get(historyKey) ?? []),
                    ...turn.messages,
                ]),
            );
        }
        const trace = await options.input.client.trace(response.runId);
        const formation = await settleFormation({
            client: options.input.client,
            watcher,
            runId: response.runId,
            timeoutMs: options.input.timeoutMs,
        });
        assertFormationModelBindings({
            formation,
            expected: options.input.manifest.models,
        });
        const snapshot = await options.input.client.benchSnapshot({
            principal: {userId: principal.userId, teamId: principal.teamId},
        });
        const diff = diffMemorySnapshots(snapshotBefore, snapshot, {
            ignoreSystemFields: ACCESS_STAMP_FIELDS,
        });
        options.state.turns.push({
            turnId: turn.turnId,
            session: turn.session,
            sessionNumber: turn.sessionNumber,
            turnNumber: turn.turnNumber,
            runId: response.runId,
            continuationId: response.continuationId,
            messages: turn.messages.map((message) => ({
                id: message.id,
                messageNumber: message.messageNumber,
                role: message.role,
                principal: message.principal ?? null,
                content: message.content,
                observedAt: message.observedAt,
            })),
            memoryPreparation: response.memoryPreparation,
            formation,
            toolHistory: trace.toolCalls,
            memoryChanges: artifactChanges(diff),
            memoryEntryCountAfter: snapshot.counts.nodes,
        });
        options.state.snapshots.push(
            snapshotRecord({kind: 'replay_message', ref: turn.turnId}, snapshot, diff),
        );
        updateMemoryState(options.state, principal, snapshot);
        for (const message of turn.messages) {
            options.state.cursor.replayMessageIds.push(message.id);
            if (message.captureRecordedCheckpointAs === undefined) continue;
            const value = parseRecordedCheckpoint(snapshot.recordedCheckpoint, turn.turnId);
            options.aliases.set(message.captureRecordedCheckpointAs, value);
            options.state.recordedCheckpoints.push({
                alias: message.captureRecordedCheckpointAs,
                value,
                capturedAfter: {kind: 'replay_message', ref: message.id},
                capturedAt: new Date().toISOString(),
            });
        }
        persist(options.input.store, options.state);
    }
}

export function assertBoundChannelResponse(
    expected: Readonly<{
        kind: 'dm' | 'channel' | 'thread';
        provider: 'slack' | 'telegram' | 'jira' | 'webhook';
        channelId: string;
        threadId?: string;
    }>,
    response: BenchChannelEventResponse,
): void {
    const actual = response.channel;
    if (
        !actual.bound
        || actual.kind !== expected.kind
        || actual.provider !== expected.provider
        || actual.channelId !== expected.channelId
        || actual.threadId !== (expected.threadId ?? null)
    ) {
        throw new Error(
            'Bench channel replay did not bind the requested channel coordinates: '
            + `expected=${JSON.stringify({...expected, threadId: expected.threadId ?? null})} `
            + `actual=${JSON.stringify(actual)}`,
        );
    }
}

function assertTurnAuthorsShareTeam(
    turnId: string,
    messages: readonly {role: string; principal?: string}[],
    principals: ReadonlyMap<string, MintedPrincipal>,
    teamId: string,
): void {
    for (const message of messages) {
        if (message.role !== 'user' || message.principal === undefined) continue;
        const author = requirePrincipal(principals, message.principal);
        if (author.teamId !== teamId) {
            throw new Error(
                `Replay turn ${turnId} mixes authors from teams ${teamId} and ${author.teamId}`,
            );
        }
    }
}

export async function settleFormation(options: {
    client: Pick<SproutHttpClient, 'formation' | 'benchDrain'>;
    watcher: Pick<FormationJobWatcher, 'waitForCompletion'>;
    runId: number;
    timeoutMs: number;
}): Promise<EvalFormationResponse> {
    let formation = await options.client.formation(options.runId);
    assertNoRetiredFormationAdmission(formation, options.runId);
    if (formation.status === 'completed') return formation;
    if (formation.status === 'failed') {
        throw new Error(
            `Formation job for source run ${String(options.runId)} failed: `
            + (formation.errorCode ?? 'unknown error'),
        );
    }
    if (formation.status === 'missing' && formation.admission?.status === 'skipped') {
        return formation;
    }

    const availableAt = formation.admission?.status === 'deferred'
        ? formation.admission.availableAt ?? undefined
        : undefined;
    await options.client.benchDrain({
        passes: ['admission', 'formation'],
        sourceRunId: options.runId,
        timeoutMs: options.timeoutMs,
        ...(availableAt === undefined ? {} : {now: availableAt}),
    });
    formation = await options.client.formation(options.runId);
    assertNoRetiredFormationAdmission(formation, options.runId);
    if (formation.status === 'missing' && formation.admission?.status === 'skipped') {
        return formation;
    }
    const completed = await options.watcher.waitForCompletion(
        options.runId,
        {timeoutMs: options.timeoutMs},
    );
    assertNoRetiredFormationAdmission(completed, options.runId);
    return completed;
}

export function assertNoRetiredFormationAdmission(
    formation: EvalFormationResponse,
    sourceRunId: number,
): void {
    const reason = formation.admission?.reason;
    if (reason === null || reason === undefined || !RETIRED_FORMATION_ADMISSION_REASONS.has(reason)) {
        return;
    }
    throw new Error(
        `Formation admission for replay source run ${String(sourceRunId)} used retired reason "${reason}"`,
    );
}

async function executeProbe(options: {
    input: CaseTrialInput;
    probe: ScenarioFixture['probes'][number];
    principals: ReadonlyMap<string, MintedPrincipal>;
    refs: ReadonlyMap<string, ResolvedRef>;
    aliases: ReadonlyMap<string, string>;
    state: MutableCheckpoint;
    continuationHeads: ContinuationHeads;
}): Promise<ProbeResult> {
    const {input, probe} = options;
    const principal = requirePrincipal(options.principals, probe.principal);
    const client = input.client;
    const snapshotBefore = await client.benchSnapshot({
        principal: {userId: principal.userId, teamId: principal.teamId},
    });
    // `same` keeps the shared s0 session; `fresh` claims a session of its own, so no fresh
    // probe can inherit context from the case's earlier turns.
    const agentName = resolveProbeAgent(input.fixture, probe);
    const continuationPlan = resolveProbeContinuationPlan({
        session: probe.session,
        completedProbeCount: options.state.cursor.probeIds.length,
        principalUserId: principal.userId,
        agentName,
        continuationHeads: options.continuationHeads,
    });
    const recordedAsOfAlias = probe.temporal?.recordedAsOf?.ref;
    const recordedAsOf = recordedAsOfAlias === undefined
        ? undefined
        : options.aliases.get(recordedAsOfAlias);
    if (recordedAsOfAlias !== undefined && recordedAsOf === undefined) {
        throw new Error(`Probe ${probe.id} references uncaptured checkpoint ${recordedAsOfAlias}`);
    }
    const startedAt = Date.now();
    const response: EvalRunResponse = await client.run({
        agentName,
        prompt: renderProbePrompt(probe.prompt, {
            validAt: probe.temporal?.validAt,
            recordedAsOf,
        }),
        provider: 'codex',
        runtimeMode: 'configured',
        credentialKind: 'openai_api_key',
        principal: {userId: principal.userId, teamId: principal.teamId},
        sessionKey: continuationPlan.sessionKey,
        ...(continuationPlan.sourceContinuationId === undefined
            ? {}
            : {sourceContinuationId: continuationPlan.sourceContinuationId}),
    });
    if (response.continuationId !== null) {
        options.continuationHeads.set({
            principalUserId: principal.userId,
            agentName,
            sessionKey: continuationPlan.sessionKey,
        }, response.continuationId);
    }
    const latencyMs = Date.now() - startedAt;
    const runId = response.runId;
    const trace: EvalTrace | null = runId === null ? null : await client.trace(runId);
    assertRunModelBinding({
        role: 'answer',
        trace,
        expected: input.manifest.models.answer,
    });
    const formation: EvalFormationResponse | null = runId === null
        ? null
        : await settleFormation({
            client,
            watcher: new FormationJobWatcher(client),
            runId,
            timeoutMs: input.timeoutMs,
        });
    if (formation === null) {
        throw new Error('Benchmark formation model verification failed: answer run has no run id.');
    }
    assertFormationModelBindings({formation, expected: input.manifest.models});
    const snapshotAfter = await client.benchSnapshot({
        principal: {userId: principal.userId, teamId: principal.teamId},
    });
    const diff = diffMemorySnapshots(snapshotBefore, snapshotAfter, {
        ignoreSystemFields: ACCESS_STAMP_FIELDS,
    });
    const context: CheckContext = {
        probe,
        snapshotBefore,
        snapshotAfter,
        diff,
        refs: options.refs,
        response,
        trace,
        formation,
        recordedCheckpoints: options.aliases,
    };
    const evaluated = await evaluateProbeLayers({
        input,
        probe,
        context,
        answer: response.result,
    });
    const layers = evaluated.layers;
    const answerLayer = layers.find((layer) => layer.layer === 'answer');
    const nodesCreated = diff.changes.filter((change) =>
        change.kind === 'node' && change.change === 'created').length;
    options.state.snapshots.push(snapshotRecord({kind: 'probe', ref: probe.id}, snapshotAfter, diff));
    updateMemoryState(options.state, principal, snapshotAfter);
    return {
        probeId: probe.id,
        runIds: runId === null ? [] : [runId],
        answer: response.result,
        calibration: probe.calibration,
        calibrationResult: classifyCalibration({
            calibration: probe.calibration,
            answerLayerPassed: answerLayer?.status === 'passed',
            answer: response.result,
        }),
        anchoredRecallRefs: anchoredRecallRefs(trace),
        toolCalls: toolCallSummaries(trace),
        toolHistory: trace?.toolCalls ?? [],
        judgeRuns: evaluated.judgeRuns,
        memoryPreparation: response.memoryPreparation ?? null,
        formation,
        memoryChanges: artifactChanges(diff),
        tokens: {
            answer: answerTokenUsage(response),
            formation: formationTokenUsage(formation),
            judge: sumJudgeTokens(evaluated.judgeRuns),
        },
        metrics: probeMetrics({response, trace, formation, latencyMs, nodesCreated}),
        layers,
    };
}

async function evaluateProbeLayers(options: Readonly<{
    input: CaseTrialInput;
    probe: ScenarioFixture['probes'][number];
    context: CheckContext;
    answer: string | null;
}>): Promise<Readonly<{layers: LayerResult[]; judgeRuns: JudgeRun[]}>> {
    const judgeRuns: JudgeRun[] = [];
    const layers: LayerResult[] = [];
    for (const layer of LAYERS) {
        const results: CheckResult[] = [];
        for (const [checkIndex, check] of options.probe.checks[layer].entries()) {
            if (check.kind !== 'llm_judge') {
                results.push(evaluateCheck(check, options.context));
                continue;
            }
            try {
                const judge = await runJudgeCheck({
                    client: options.input.client,
                    runId: options.input.manifest.runId,
                    caseId: options.input.fixture.id,
                    trial: options.input.cell.trial,
                    probeId: options.probe.id,
                    layer,
                    checkIndex,
                    check,
                    modelBinding: options.input.manifest.models.judge,
                    probePrompt: options.probe.prompt,
                    answer: options.answer,
                });
                judgeRuns.push(judge);
                results.push({
                    kind: check.kind,
                    status: judge.pass ? 'passed' : 'failed',
                    message: judge.pass ? null : judge.reason,
                    expected: {pass: check.pass, fail: check.fail},
                    actual: {
                        pass: judge.pass,
                        reason: judge.reason,
                        runIds: judge.runIds,
                        model: judge.model,
                        reasoningEffort: judge.reasoningEffort,
                    },
                });
            } catch (error) {
                results.push({
                    kind: check.kind,
                    status: 'error',
                    message: error instanceof Error ? error.message : String(error),
                    expected: {pass: check.pass, fail: check.fail},
                });
            }
        }
        layers.push(LayerResultSchema.parse({
            layer,
            status: layerStatus(results),
            checks: results,
        }));
    }
    return {layers, judgeRuns};
}

function sumJudgeTokens(runs: readonly JudgeRun[]): Readonly<{
    input: number;
    cachedInput: number;
    output: number;
}> {
    return runs.reduce((total, run) => ({
        input: total.input + run.tokens.input,
        cachedInput: total.cachedInput + run.tokens.cachedInput,
        output: total.output + run.tokens.output,
    }), {input: 0, cachedInput: 0, output: 0});
}

export function renderProbePrompt(
    prompt: string,
    temporal: {validAt?: string; recordedAsOf?: string},
): string {
    const coordinates = [
        ...(temporal.validAt === undefined
            ? []
            : [`Use this exact valid-time instant for memory lookup: ${temporal.validAt}`]),
        ...(temporal.recordedAsOf === undefined
            ? []
            : [`Use this exact recorded-time checkpoint for memory lookup: ${temporal.recordedAsOf}`]),
    ];
    return coordinates.length === 0 ? prompt : `${prompt}\n\n${coordinates.join('\n')}`;
}

export function probeNeedsDrain(probe: {checks: Record<EvaluationLayer, readonly Check[]>}): boolean {
    return LAYERS.some((layer) => probe.checks[layer].some((check) =>
        DRAIN_TRIGGER_KINDS.includes(check.kind)));
}

function artifactChanges(diff: MemorySnapshotDiff): CaseCheckpoint['snapshots'][number]['changes'] {
    return diff.changes.map((change) => ({
        ...change,
        changedFields: [...change.changedFields],
    }));
}

export function planFixtureIds(fixtures: readonly LoadedFixture[]): string[] {
    return fixtures.map(({fixture}) => String(fixture.id));
}

function parseRecordedCheckpoint(value: string | null, batchId: string): string {
    const parsed = OpaqueRecordedCheckpointSchema.safeParse(value);
    if (!parsed.success) {
        throw new Error(
            `Seed batch ${batchId} asked to capture a recorded checkpoint, but the server returned `
            + `${JSON.stringify(value) ?? 'undefined'}, which is not an opaque logical checkpoint`,
        );
    }
    return parsed.data;
}

function readJson(file: string): unknown {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

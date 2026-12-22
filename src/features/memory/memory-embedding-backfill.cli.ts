import type {AppConfig} from '../../platform/config/app.config';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {DataSource} from 'typeorm';
import {initDataSource} from '../../platform/persistence/data-source';
import type {MetricsSink} from '../../platform/metrics/metrics-sink';
import {OpenAiEmbeddingProvider} from './embedding/openai-embedding.provider';
import {planMemoryEmbeddingBackfill} from './embedding/memory-embedding-backfill';
import {MemoryEmbeddingMetricsService} from './embedding/memory-embedding.metrics';
import {MemoryEmbeddingService} from './embedding/memory-embedding.service';
import {loadMemoryCliContext} from './memory-cli-context';
import type {MemoryEntityRegistryService} from './memory-entity-registry.service';
import {MemoryGraphService} from './memory-graph.service';
import type {MemoryEntityDefinition} from './memory-graph-schema';
import type {MemoryStore} from './memory-store.types';

const DEFAULT_PAGE_SIZE = 200;

/**
 * Fills the embedding slot for rows written before the vector leg existed, and
 * for rows whose prose changed while the provider was unavailable.
 *
 * The normal write path already embeds, so this is a repair tool, not a
 * pipeline: declaring a slot on an entity that already has rows, switching the
 * model, or recovering from a provider outage. It is idempotent — the digest
 * companion is what makes a re-run cheap — so running it twice costs one read
 * pass and no provider calls.
 *
 * Changing the *dimension count* is not this tool's job. Dimensions are fixed
 * per field at schema time, and a new width needs `store.reembedVectorField`,
 * which recreates the vector storage first. A plain rebuild cannot help there:
 * unlike the fulltext index, a vector cannot be recomputed from the row alone.
 */
async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const {config, definitions} = loadMemoryCliContext();
    const graphs = new MemoryGraphService(
        config,
        {collect: () => definitions} as MemoryEntityRegistryService,
    );
    const telemetry = options.dryRun || !config.memoryEnabled || !config.memoryEmbeddingEnabled
        ? undefined : await initDataSource(config.storagePath);
    const embeddings = createEmbeddingService(config, telemetry);
    try {
        if (!config.memoryEnabled) {
            process.stdout.write('memory.enabled is false; nothing to backfill.\n');
            return 0;
        }
        if (!embeddings.enabled && !options.dryRun) {
            process.stderr.write(
                'memory.embedding.enabled is false or no provider is configured; '
                + 'run with --dry-run to see the plan, or enable embedding to write vectors.\n',
            );
            return 1;
        }

        const teamIds = loadTeamIds(config.storagePath, options.team);

        let embedded = 0;
        let fresh = 0;
        let empty = 0;
        let unsafe = 0;
        let planned = 0;
        for (const teamId of teamIds) {
            const active = await graphs.requireForTeam(teamId);
            const entities = [...active.definitions.entities.values()]
                .filter((entity) => entity.embeddings.length > 0)
                .filter((entity) => options.entity === null || entity.name === options.entity);
            if (entities.length === 0) {
                process.stdout.write(
                    `Team ${teamId}: no entity declares a matching embedding slot.\n`,
                );
                continue;
            }
            for (const entity of entities) {
                const counts = await backfillEntity({
                    teamId,
                    entity,
                    store: active.store,
                    embeddings,
                    pageSize: options.pageSize,
                    staleOnly: options.staleOnly,
                    dryRun: options.dryRun,
                });
                embedded += counts.embedded;
                fresh += counts.fresh;
                empty += counts.empty;
                unsafe += counts.unsafe;
                planned += counts.planned;
                process.stdout.write(
                    `Team ${teamId}, ${entity.name}: ${String(counts.planned)} to embed, `
                    + `${String(counts.embedded)} written, ${String(counts.fresh)} already current, `
                    + `${String(counts.empty)} without indexable prose, `
                    + `${String(counts.unsafe)} rejected by the privacy boundary.\n`,
                );
            }
        }
        process.stdout.write(
            `${options.dryRun ? 'Would embed' : 'Embedded'} ${String(options.dryRun ? planned : embedded)} `
            + `of ${String(planned + fresh + empty + unsafe)} rows `
            + `(${String(fresh)} current, ${String(empty)} without prose, `
            + `${String(unsafe)} unsafe).\n`,
        );
        return 0;
    } finally {
        await graphs.onApplicationShutdown();
        await telemetry?.destroy();
    }
}

function createEmbeddingService(config: AppConfig, telemetry?: DataSource): MemoryEmbeddingService {
    const sink: MetricsSink = {
        recordOperation: () => undefined,
        recordMeasurement: () => undefined,
    };
    const metrics = new MemoryEmbeddingMetricsService(sink);
    const provider = config.memoryEmbeddingEnabled
        ? new OpenAiEmbeddingProvider(config, undefined, telemetry)
        : undefined;
    return new MemoryEmbeddingService(config, metrics, provider);
}

async function backfillEntity(input: Readonly<{
    teamId: string;
    entity: MemoryEntityDefinition;
    store: MemoryStore;
    embeddings: MemoryEmbeddingService;
    pageSize: number;
    staleOnly: boolean;
    dryRun: boolean;
}>): Promise<Readonly<{
    planned: number;
    embedded: number;
    fresh: number;
    empty: number;
    unsafe: number;
}>> {
    const collection = input.store.nodes[input.entity.name];
    let offset = 0;
    let planned = 0;
    let embedded = 0;
    let fresh = 0;
    let empty = 0;
    let unsafe = 0;
    for (;;) {
        const nodes = await collection.find({limit: input.pageSize, offset});
        if (nodes.length === 0) break;
        offset += nodes.length;
        const plan = planMemoryEmbeddingBackfill({
            entity: input.entity,
            nodes,
            model: input.embeddings.model,
            dimensions: input.embeddings.dimensions,
            maxInputChars: input.embeddings.maxInputChars,
            staleOnly: input.staleOnly,
        });
        fresh += plan.fresh;
        empty += plan.empty;
        unsafe += plan.unsafe;
        planned += plan.targets.length;
        if (input.dryRun || plan.field === null || plan.digestField === null) continue;
        const embeddingField = plan.field;
        const embeddingDigestField = plan.digestField;
        // One provider call per page, then one write per row. Never inside a
        // transaction: better-sqlite3 is synchronous and a held write lock would
        // stall every other memory write for the duration of the HTTP call.
        const vectors = await input.embeddings.embedDocuments(
            plan.targets.map((target) => target.text),
            {attribution: {teamId: input.teamId, operation: 'backfill'}},
        );
        if (vectors === null) {
            process.stderr.write(
                `${input.entity.name}: embedding failed for a page of `
                + `${String(plan.targets.length)} rows; they stay stale and a re-run will retry them.\n`,
            );
            continue;
        }
        for (const [index, target] of plan.targets.entries()) {
            const vector = vectors.at(index);
            if (vector === undefined) continue;
            const written = await input.store.transaction(async (transaction) => {
                const current = await transaction.nodes[input.entity.name].getById(target.id);
                if (current === null || current === undefined) return false;
                const currentPlan = planMemoryEmbeddingBackfill({
                    entity: input.entity,
                    nodes: [current],
                    model: input.embeddings.model,
                    dimensions: input.embeddings.dimensions,
                    maxInputChars: input.embeddings.maxInputChars,
                    staleOnly: false,
                });
                const currentTarget = currentPlan.targets.at(0);
                if (currentTarget === undefined || currentTarget.digest !== target.digest) {
                    return false;
                }
                if (vector.digest !== currentTarget.digest) return false;
                await transaction.nodes[input.entity.name].update(target.id, {
                    [embeddingField]: vector.vector,
                    [embeddingDigestField]: vector.digest,
                });
                return true;
            });
            if (written) embedded += 1;
        }
    }
    return {planned, embedded, fresh, empty, unsafe};
}

type BackfillOptions = Readonly<{
    dryRun: boolean;
    staleOnly: boolean;
    pageSize: number;
    entity: string | null;
    team: string | null;
}>;

function parseArgs(argv: readonly string[]): BackfillOptions {
    const value = (flag: string): string | null => {
        const index = argv.indexOf(flag);
        return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null;
    };
    const pageSize = Number(value('--page-size') ?? DEFAULT_PAGE_SIZE);
    return Object.freeze({
        dryRun: argv.includes('--dry-run'),
        staleOnly: argv.includes('--stale-only'),
        pageSize: Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE,
        entity: value('--entity'),
        team: value('--team'),
    });
}

function loadTeamIds(storagePath: string, requested: string | null): readonly string[] {
    const database = new Database(path.resolve(storagePath), {
        readonly: true,
        fileMustExist: true,
    });
    try {
        const rows = database.prepare('SELECT teamId FROM teams ORDER BY teamId ASC').all() as Array<{
            teamId: unknown;
        }>;
        const teamIds = rows.flatMap(({teamId}) => (
            typeof teamId === 'string' && teamId.trim() ? [teamId.trim()] : []
        ));
        if (requested === null) return Object.freeze(teamIds);
        const normalized = requested.trim();
        if (!teamIds.includes(normalized)) {
            throw new Error(`Unknown team "${requested}".`);
        }
        return Object.freeze([normalized]);
    } finally {
        database.close();
    }
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Memory embedding backfill failed: ${message}\n`);
        process.exitCode = 1;
    });

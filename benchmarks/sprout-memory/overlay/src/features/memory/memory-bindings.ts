import {Injectable, type Provider} from '@nestjs/common';
import {
    benchFaultState,
    consumeBenchEmbeddingFailure,
} from '../../bench/bench-fault-state';
import {
    EMBEDDING_PROVIDER,
    EmbeddingProviderError,
    type EmbeddingProvider,
    type EmbeddingRequestOptions,
} from './embedding/embedding-provider';
import {OpenAiEmbeddingProvider} from './embedding/openai-embedding.provider';
import {
    MEMORY_DATABASE_PROVIDER,
    SqliteMemoryDatabaseProvider,
    type MemoryDatabaseHandle,
    type MemoryDatabaseProvider,
} from './memory-database.provider';

/**
 * Same-path replacement of `src/features/memory/memory-bindings.ts`, shipped only in the
 * sprout-memory benchmark image. It exports the same `MEMORY_REPLACEABLE_BINDINGS` name
 * with the same shape, so `MemoryModule` is untouched.
 *
 * Keep this file minimal — it is the entire drift surface against production.
 */

@Injectable()
export class BenchFaultInjectingEmbeddingProvider implements EmbeddingProvider {
    constructor(private readonly delegate: OpenAiEmbeddingProvider) {}

    get model(): string {
        return this.delegate.model;
    }

    get dimensions(): number {
        return this.delegate.dimensions;
    }

    async embed(
        texts: readonly string[],
        options?: EmbeddingRequestOptions,
    ): Promise<readonly (readonly number[])[]> {
        const fault = benchFaultState().embedding;
        if (fault.mode !== 'healthy' && consumeBenchEmbeddingFailure()) {
            if (fault.mode === 'timeout') {
                await new Promise<void>((resolve) => setTimeout(resolve, fault.latencyMs));
                return this.delegate.embed(texts, options);
            }
            throw new EmbeddingProviderError(
                'bench fault injection: the embedding provider is failing',
                null,
                {retryable: true},
            );
        }
        return this.delegate.embed(texts, options);
    }
}

const GUARDED_DATABASE_MEMBERS: ReadonlySet<string> = new Set([
    'prepare',
    'exec',
    'pragma',
    'transaction',
]);

@Injectable()
export class BenchFaultInjectingMemoryDatabaseProvider implements MemoryDatabaseProvider {
    constructor(private readonly delegate: SqliteMemoryDatabaseProvider) {}

    open(): MemoryDatabaseHandle {
        const handle = this.delegate.open();
        return new Proxy(handle, {
            get: (target, property) => {
                if (
                    typeof property === 'string'
                    && GUARDED_DATABASE_MEMBERS.has(property)
                    && benchFaultState().memoryDatabase.mode === 'unavailable'
                ) {
                    return () => {
                        throw new Error(
                            'bench fault injection: the memory database is unavailable '
                            + `(blocked ${property})`,
                        );
                    };
                }
                const value = Reflect.get(target, property) as unknown;
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
    }
}

export const MEMORY_REPLACEABLE_BINDINGS: readonly Provider[] = [
    OpenAiEmbeddingProvider,
    SqliteMemoryDatabaseProvider,
    {provide: EMBEDDING_PROVIDER, useClass: BenchFaultInjectingEmbeddingProvider},
    {provide: MEMORY_DATABASE_PROVIDER, useClass: BenchFaultInjectingMemoryDatabaseProvider},
];

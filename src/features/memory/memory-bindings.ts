import type {Provider} from '@nestjs/common';
import {EMBEDDING_PROVIDER} from './embedding/embedding-provider';
import {OpenAiEmbeddingProvider} from './embedding/openai-embedding.provider';
import {MEMORY_DATABASE_PROVIDER, SqliteMemoryDatabaseProvider} from './memory-database.provider';

/**
 * The single override point of the memory subsystem: a derived image (the
 * benchmark one, for instance) ships a same-path replacement of this file with
 * fault-injecting implementations, and nothing else in the module graph needs
 * patching. Keep every replaceable binding here and none of them inline in
 * `MemoryModule`.
 */
export const MEMORY_REPLACEABLE_BINDINGS: readonly Provider[] = [
    // Always constructed, never always used: the service gates on
    // `memory.embedding.enabled`, so a runtime with the feature off holds a
    // provider that is never called rather than a conditional graph.
    {provide: EMBEDDING_PROVIDER, useClass: OpenAiEmbeddingProvider},
    {provide: MEMORY_DATABASE_PROVIDER, useClass: SqliteMemoryDatabaseProvider},
];

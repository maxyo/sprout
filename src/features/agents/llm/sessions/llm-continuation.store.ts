import {Injectable} from '@nestjs/common';
import {createHash, randomUUID} from 'node:crypto';
import type {EntityManager} from 'typeorm';
import {z} from 'zod';
import {AppConfig} from '../../../../platform/config/app.config';
import {
    LlmContinuationRepository,
    type LlmContinuationRecord,
} from '../../../../platform/persistence/repositories/llm-continuation.repository';
import {StaleSessionError} from '../contracts/executor.errors';
import {ContinuationIdSchema} from '../continuations/continuation.contracts';
import {
    AnthropicContinuationStateSchema,
    ExecutorContinuationStateSchema,
    LLM_CONTINUATION_SHA256_DIGEST_PATTERN,
    LlmContinuationAccessSchema,
    LlmContinuationExpiryPolicySchema,
    LlmContinuationStateSchema,
    LlmContinuationStateKindSchema,
    LlmContinuationUsageSchema,
    OpenAiContinuationStateSchema,
    type AnthropicContinuationState,
    type LlmContinuationAccess,
    type LlmContinuationExpiryPolicy,
    type LlmContinuationSnapshot,
    type LlmContinuationState,
    type LlmContinuationStateKind,
    type LlmContinuationUsage,
    type OpenAiContinuationState,
} from './llm-continuation.types';

const MAX_API_CONTINUATION_STATE_BYTES = 8 * 1024 * 1024;

type StateForKind<TKind extends LlmContinuationStateKind> = Extract<
    LlmContinuationState,
    {kind: TKind}
>;

export type LoadLlmContinuationInput<TKind extends LlmContinuationStateKind> = {
    id: string;
    usage: Exclude<LlmContinuationUsage, 'formation_seed'>;
    access: LlmContinuationAccess;
    stateKind: TKind;
    agentName?: string;
    scopeId?: string | null;
};

export type CreateLlmContinuationInput<TState extends LlmContinuationState> = {
    id?: string;
    parentId: string | null;
    usage: Exclude<LlmContinuationUsage, 'formation_seed'>;
    access: LlmContinuationAccess;
    agentName: string;
    scopeId: string | null;
    state: TState;
    expiresAt?: Date;
    expiryPolicy?: LlmContinuationExpiryPolicy;
};

export type ForkApiContinuationInput = {
    source: {
        id: string;
        stateDigest: string;
        usage: 'interactive';
        bindingDigest: null;
    };
    target: {
        usage: 'formation_seed';
        agentName: string;
        scopeId: string;
        bindingDigest: string;
        expiresAt: Date;
    };
};

export type LlmContinuationStoreOptions = {
    manager?: EntityManager;
};

const ForkApiContinuationInputSchema = z.strictObject({
    source: z.strictObject({
        id: z.string().trim().min(1).max(256),
        stateDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
        usage: z.literal('interactive'),
        bindingDigest: z.null(),
    }),
    target: z.strictObject({
        usage: z.literal('formation_seed'),
        agentName: z.string().trim().min(1).max(256),
        scopeId: z.string().trim().min(1).max(512),
        bindingDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
        expiresAt: z.date(),
    }),
});

const PersistedContinuationEnvelopeSchema = z.strictObject({
    version: z.literal(1),
    id: z.string().trim().min(1).max(256),
    parentId: z.string().trim().min(1).max(256).nullable(),
    usage: LlmContinuationUsageSchema,
    access: LlmContinuationAccessSchema,
    agentName: z.string().trim().min(1).max(256),
    scopeId: z.string().trim().min(1).max(512).nullable(),
    stateKind: LlmContinuationStateKindSchema,
    stateDigest: z.string().regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    state: LlmContinuationStateSchema,
});

type PersistedContinuationEnvelope = z.infer<typeof PersistedContinuationEnvelopeSchema>;

export type LlmContinuationForensicRecord = Omit<
    LlmContinuationRecord,
    'stateJson'
> & {
    state: PersistedContinuationEnvelope;
};

export type LlmContinuationForensicChain = Readonly<{
    records: LlmContinuationForensicRecord[];
    missingIds: string[];
}>;

export class LlmContinuationProviderMismatchError extends Error {
    constructor(_continuationId: string, expected: string, actual: string) {
        super(
            `Continuation belongs to provider "${actual}" but was accessed as "${expected}".`,
        );
        this.name = LlmContinuationProviderMismatchError.name;
    }
}

export class LlmContinuationBindingMismatchError extends Error {
    constructor(
        _continuationId: string,
        readonly field: string,
    ) {
        super(`Continuation does not match the expected ${field} binding.`);
        this.name = 'LlmContinuationBindingMismatchError';
    }
}

export class LlmContinuationIntegrityError extends Error {
    constructor(_continuationId: string, message: string) {
        super(`Continuation failed integrity validation: ${message}`);
        this.name = 'LlmContinuationIntegrityError';
    }
}

export class LlmContinuationRevokedError extends Error {
    constructor() {
        super('Continuation access has been revoked.');
        this.name = LlmContinuationRevokedError.name;
    }
}

export class LlmContinuationUnavailableError extends StaleSessionError {
    constructor(continuationId: string) {
        super('Continuation state is unavailable.', continuationId);
        this.name = LlmContinuationUnavailableError.name;
    }
}

export type AssertLlmContinuationLineageInput = {
    childId: string;
    parentId: string | null;
    usage: LlmContinuationUsage;
    provider: LlmContinuationAccess['provider'];
    model: string;
    runtimeMode: LlmContinuationAccess['runtimeMode'];
    principalUserId: string | null;
    credentialOwnerUserId: string | null;
    credentialSource: string | null;
    teamId: string | null;
    bindingDigest: string | null;
    agentName: string;
    scopeId: string | null;
};

@Injectable()
export class LlmContinuationStore {
    constructor(
        private readonly repository: LlmContinuationRepository,
        private readonly config: AppConfig,
    ) {}

    allocateId(): string {
        return randomUUID();
    }

    async load<TKind extends LlmContinuationStateKind>(
        params: LoadLlmContinuationInput<TKind>,
        options: LlmContinuationStoreOptions = {},
    ): Promise<LlmContinuationSnapshot<StateForKind<TKind>> | null> {
        const now = new Date();
        const row = await this.findAvailableRow(params.id, now, options.manager);
        if (!row) return null;
        const decoded = this.decode(row);
        const expectedSourceUsage = sourceUsageForTarget(params.usage);
        if (decoded.snapshot.usage !== expectedSourceUsage) {
            throw new LlmContinuationBindingMismatchError(params.id, 'usage');
        }
        assertAccess(params.id, params.access, decoded.snapshot.access);
        if (decoded.snapshot.state.kind !== params.stateKind) {
            throw new LlmContinuationBindingMismatchError(params.id, 'state kind');
        }
        if (
            params.agentName !== undefined
            && decoded.snapshot.agentName !== normalizeRequired(params.agentName, 'agentName')
        ) {
            throw new LlmContinuationBindingMismatchError(params.id, 'agent');
        }
        if (
            params.scopeId !== undefined
            && decoded.snapshot.scopeId !== normalizeNullable(params.scopeId)
        ) {
            throw new LlmContinuationBindingMismatchError(params.id, 'scope');
        }
        return decoded.snapshot as LlmContinuationSnapshot<StateForKind<TKind>>;
    }

    async inspectContinuation(
        id: string,
        options: LlmContinuationStoreOptions = {},
    ): Promise<LlmContinuationSnapshot> {
        const normalizedId = normalizeContinuationId(id);
        const row = await this.findAvailableRow(normalizedId, new Date(), options.manager);
        if (!row) throw new LlmContinuationUnavailableError(normalizedId);
        return this.decode(row).snapshot;
    }

    async readForensicChain(
        referencedIds: readonly string[],
    ): Promise<LlmContinuationForensicChain> {
        const pending = [...new Set(referencedIds.map(normalizeContinuationId))];
        const visited = new Set<string>();
        const records: LlmContinuationForensicRecord[] = [];
        const missingIds: string[] = [];
        for (const id of pending) {
            if (visited.has(id)) continue;
            visited.add(id);
            const row = await this.repository.findById(id);
            if (row === null) {
                missingIds.push(id);
                continue;
            }
            const decoded = this.decode(row);
            const {stateJson, ...metadata} = row;
            void stateJson;
            records.push({...metadata, state: decoded.envelope});
            if (row.parentId !== null && !visited.has(row.parentId)) {
                pending.push(row.parentId);
            }
        }
        records.sort((left, right) => (
            left.createdAt.getTime() - right.createdAt.getTime()
            || left.id.localeCompare(right.id)
        ));
        missingIds.sort();
        return {records, missingIds};
    }

    async assertLineage(input: AssertLlmContinuationLineageInput): Promise<void> {
        const snapshot = await this.inspectContinuation(input.childId);
        const parentId = input.parentId === null
            ? null
            : normalizeContinuationId(input.parentId);
        if (
            snapshot.parentId !== parentId
            || snapshot.usage !== input.usage
            || snapshot.access.provider !== input.provider
            || snapshot.access.model !== input.model
            || snapshot.access.runtimeMode !== input.runtimeMode
            || snapshot.access.principalUserId !== input.principalUserId
            || snapshot.access.credentialOwnerUserId !== input.credentialOwnerUserId
            || snapshot.access.credentialSource !== input.credentialSource
            || snapshot.access.teamId !== input.teamId
            || snapshot.access.bindingDigest !== input.bindingDigest
            || snapshot.agentName !== input.agentName
            || snapshot.scopeId !== input.scopeId
        ) {
            throw new LlmContinuationIntegrityError(input.childId, 'lineage attestation mismatch');
        }
    }

    revoke(id: string, options: LlmContinuationStoreOptions = {}): Promise<void> {
        const normalizedId = normalizeContinuationId(id);
        if (options.manager) return this.repository.revoke(normalizedId, options.manager);
        return this.repository.transaction(async (manager) => {
            await this.repository.revoke(normalizedId, manager);
        });
    }

    async create<TState extends LlmContinuationState>(
        input: CreateLlmContinuationInput<TState>,
        options: LlmContinuationStoreOptions = {},
    ): Promise<LlmContinuationSnapshot<TState>> {
        const execute = async (manager: EntityManager): Promise<LlmContinuationSnapshot<TState>> => {
            const now = new Date();
            const id = normalizeContinuationId(input.id ?? this.allocateId());
            const usage = LlmContinuationUsageSchema.parse(input.usage);
            const expiryPolicy = input.expiryPolicy === undefined
                ? null
                : LlmContinuationExpiryPolicySchema.parse(input.expiryPolicy);
            if (usage === 'formation_seed') {
                throw new Error('Formation seeds must be created with forkApiContinuation.');
            }
            if (expiryPolicy !== null && usage !== 'interactive') {
                throw new Error('Sliding continuation expiry is only supported for interactive usage.');
            }
            if (expiryPolicy !== null && input.expiresAt !== undefined) {
                throw new Error('Continuation expiresAt and expiryPolicy are mutually exclusive.');
            }
            const access = LlmContinuationAccessSchema.parse(input.access);
            const state = normalizeState(input.state);
            const agentName = normalizeRequired(input.agentName, 'agentName');
            const scopeId = normalizeNullable(input.scopeId);
            const parentId = input.parentId === null
                ? null
                : normalizeContinuationId(input.parentId);
            assertStateMatchesAccess(usage, access, state);
            if (parentId === id) {
                throw new Error('A continuation cannot be its own parent.');
            }
            let parent: LlmContinuationSnapshot | null = null;
            if (parentId !== null) {
                const parentRow = await this.findAvailableRow(
                    parentId,
                    now,
                    manager,
                );
                if (!parentRow) {
                    throw new StaleSessionError(
                        'Continuation source is unavailable.',
                        parentId,
                    );
                }
                parent = this.decode(parentRow).snapshot;
                assertParentCompatible({
                    parent,
                    usage,
                    access,
                    stateKind: state.kind,
                });
            } else if (usage === 'formation_attempt') {
                throw new Error('A formation attempt requires a formation seed parent.');
            }
            const requestedExpiresAt = input.expiresAt
                ?? new Date(now.getTime() + (
                    expiryPolicy?.ttlMs ?? this.config.historyCleanupTtlMs
                ));
            const expiresAt = parent && expiryPolicy === null && requestedExpiresAt > parent.expiresAt
                ? parent.expiresAt
                : requestedExpiresAt;
            assertFutureExpiration(expiresAt, now);
            const created = await this.insertSnapshot({
                id,
                parentId,
                usage,
                access,
                agentName,
                scopeId,
                state,
                createdAt: now,
                expiresAt,
            }, manager);
            return created;
        };
        return options.manager
            ? execute(options.manager)
            : this.repository.transaction(execute);
    }

    async forkApiContinuation(
        input: ForkApiContinuationInput,
        options: LlmContinuationStoreOptions = {},
    ): Promise<LlmContinuationSnapshot<OpenAiContinuationState | AnthropicContinuationState>> {
        const parsed = ForkApiContinuationInputSchema.parse(input);
        const execute = async (
            manager: EntityManager,
        ): Promise<LlmContinuationSnapshot<OpenAiContinuationState | AnthropicContinuationState>> => {
            const now = new Date();
            assertFutureExpiration(parsed.target.expiresAt, now);
            const sourceRow = await this.findAvailableRow(
                parsed.source.id,
                now,
                manager,
            );
            if (!sourceRow) {
                throw new StaleSessionError(
                    'Continuation source is unavailable.',
                    parsed.source.id,
                );
            }
            const source = this.decode(sourceRow).snapshot;
            if (source.usage !== parsed.source.usage) {
                throw new LlmContinuationBindingMismatchError(source.id, 'usage');
            }
            if (source.stateDigest !== parsed.source.stateDigest) {
                throw new LlmContinuationBindingMismatchError(source.id, 'state digest');
            }
            if (source.access.bindingDigest !== parsed.source.bindingDigest) {
                throw new LlmContinuationBindingMismatchError(source.id, 'source');
            }
            if (source.access.runtimeMode !== 'api' || source.state.kind === 'executor_state') {
                throw new LlmContinuationBindingMismatchError(source.id, 'API runtime');
            }
            const access = LlmContinuationAccessSchema.parse({
                ...source.access,
                bindingDigest: parsed.target.bindingDigest,
            }) as LlmContinuationAccess;
            const expiresAt = parsed.target.expiresAt > source.expiresAt
                ? source.expiresAt
                : parsed.target.expiresAt;
            assertFutureExpiration(expiresAt, now);
            const target = await this.insertSnapshot({
                id: this.allocateId(),
                parentId: source.id,
                usage: parsed.target.usage,
                access,
                agentName: parsed.target.agentName,
                scopeId: parsed.target.scopeId,
                state: source.state,
                createdAt: now,
                expiresAt,
            }, manager);
            if (target.stateDigest !== source.stateDigest) {
                throw new LlmContinuationIntegrityError(
                    target.id,
                    'forked state digest changed',
                );
            }
            return target;
        };
        return options.manager
            ? execute(options.manager)
            : this.repository.transaction(execute);
    }

    cleanupUnavailable(params: {
        now: Date;
        limit: number;
        protectedIds?: readonly string[];
    }): Promise<number> {
        return this.repository.cleanupUnavailable({
            now: params.now,
            limit: params.limit,
            protectedIds: params.protectedIds ?? [],
        });
    }

    cleanupExpiredFormationContinuations(params: {
        now: Date;
        limit: number;
    }): Promise<number> {
        return this.repository.cleanupExpiredFormation(params);
    }

    deleteEphemeralContinuation(
        params: {id: string; usage: 'formation_seed' | 'formation_attempt'},
        options: LlmContinuationStoreOptions = {},
    ): Promise<boolean> {
        return this.repository.deleteEphemeral({
            ...params,
            id: normalizeContinuationId(params.id),
        }, options.manager);
    }

    private async insertSnapshot<TState extends LlmContinuationState>(
        input: Omit<LlmContinuationSnapshot<TState>, 'stateDigest'>,
        manager: EntityManager,
    ): Promise<LlmContinuationSnapshot<TState>> {
        const stateJson = JSON.stringify(input.state);
        assertStateSize(input.state, stateJson);
        const stateDigest = digest(stateJson);
        const envelope: PersistedContinuationEnvelope = {
            version: 1,
            id: input.id,
            parentId: input.parentId,
            usage: input.usage,
            access: input.access,
            agentName: input.agentName,
            scopeId: input.scopeId,
            stateKind: input.state.kind,
            stateDigest,
            createdAt: input.createdAt.toISOString(),
            expiresAt: input.expiresAt.toISOString(),
            state: input.state,
        };
        await this.repository.insert({
            id: input.id,
            parentId: input.parentId,
            usage: input.usage,
            provider: input.access.provider,
            model: input.access.model,
            runtimeMode: input.access.runtimeMode,
            principalUserId: input.access.principalUserId,
            credentialOwnerUserId: input.access.credentialOwnerUserId,
            teamId: input.access.teamId,
            credentialFingerprint: input.access.credentialFingerprint,
            bindingDigest: input.access.bindingDigest,
            compatibilityDigest: input.access.compatibilityDigest,
            agentName: input.agentName,
            scopeId: input.scopeId,
            credentialSource: input.access.credentialSource,
            stateKind: input.state.kind,
            stateJson: JSON.stringify(envelope),
            stateDigest,
            createdAt: input.createdAt,
            expiresAt: input.expiresAt,
        }, manager);
        return {
            id: input.id,
            parentId: input.parentId,
            usage: input.usage,
            access: input.access,
            agentName: input.agentName,
            scopeId: input.scopeId,
            state: input.state,
            stateDigest,
            createdAt: input.createdAt,
            expiresAt: input.expiresAt,
        };
    }

    private async findAvailableRow(
        id: string,
        now: Date,
        manager?: EntityManager,
    ): Promise<LlmContinuationRecord | null> {
        const normalizedId = normalizeContinuationId(id);
        const row = await this.repository.findById(normalizedId, manager);
        if (!row) return null;
        if (await this.repository.isRevoked(normalizedId, manager)) {
            throw new LlmContinuationRevokedError();
        }
        if (row.expiresAt <= now) return null;
        return row;
    }

    private decode(record: LlmContinuationRecord): {
        snapshot: LlmContinuationSnapshot;
        stateJson: string;
        envelope: PersistedContinuationEnvelope;
    } {
        const parsedId = ContinuationIdSchema.safeParse(record.id);
        if (!parsedId.success) {
            throw new LlmContinuationIntegrityError('', 'persisted continuation id is invalid');
        }
        const id = parsedId.data;
        let envelope: PersistedContinuationEnvelope;
        try {
            envelope = PersistedContinuationEnvelopeSchema.parse(
                JSON.parse(record.stateJson) as unknown,
            );
        } catch {
            throw new LlmContinuationIntegrityError(id, 'continuation envelope is unreadable');
        }
        let usage: LlmContinuationUsage;
        let access: LlmContinuationAccess;
        let stateKind: LlmContinuationStateKind;
        let stateDigest: string;
        let agentName: string;
        let parentId: string | null;
        let createdAt: Date;
        let expiresAt: Date;
        try {
            usage = LlmContinuationUsageSchema.parse(record.usage);
            access = LlmContinuationAccessSchema.parse({
                provider: record.provider,
                model: record.model,
                runtimeMode: record.runtimeMode,
                principalUserId: record.principalUserId,
                credentialOwnerUserId: record.credentialOwnerUserId,
                teamId: record.teamId,
                credentialSource: record.credentialSource,
                credentialFingerprint: record.credentialFingerprint,
                bindingDigest: record.bindingDigest,
                compatibilityDigest: record.compatibilityDigest,
            }) as LlmContinuationAccess;
            stateKind = LlmContinuationStateKindSchema.parse(record.stateKind);
            stateDigest = z.string()
                .regex(LLM_CONTINUATION_SHA256_DIGEST_PATTERN)
                .parse(record.stateDigest);
            agentName = normalizeRequired(record.agentName, 'agentName');
            parentId = record.parentId === null
                ? null
                : normalizeContinuationId(record.parentId);
            createdAt = requireValidDate(record.createdAt, 'createdAt');
            expiresAt = requireValidDate(record.expiresAt, 'expiresAt');
        } catch {
            throw new LlmContinuationIntegrityError(id, 'persisted metadata is invalid');
        }
        const state = normalizePersistedState(envelope.state, id);
        const stateJson = JSON.stringify(state);
        if (
            envelope.id !== id
            || envelope.parentId !== parentId
            || envelope.usage !== usage
            || !sameAccess(envelope.access, access)
            || envelope.agentName !== agentName
            || envelope.scopeId !== normalizeNullable(record.scopeId)
            || envelope.stateKind !== stateKind
            || state.kind !== envelope.stateKind
            || envelope.stateDigest !== stateDigest
            || digest(stateJson) !== stateDigest
            || envelope.createdAt !== createdAt.toISOString()
            || envelope.expiresAt !== expiresAt.toISOString()
        ) {
            throw new LlmContinuationIntegrityError(id, 'continuation metadata does not match');
        }
        assertStateMatchesAccess(usage, access, state);
        assertStateSize(state, stateJson);
        return {
            snapshot: {
                id,
                parentId,
                usage,
                access,
                agentName,
                scopeId: normalizeNullable(record.scopeId),
                state,
                stateDigest,
                createdAt,
                expiresAt,
            },
            stateJson,
            envelope,
        };
    }
}

function normalizeState<TState extends LlmContinuationState>(state: TState): TState {
    switch (state.kind) {
        case 'openai_responses_input':
            return OpenAiContinuationStateSchema.parse({
                ...state,
                input: compactApiStateItems(
                    state.input,
                    (input) => ({...state, input}),
                ),
            }) as TState;
        case 'anthropic_messages':
            return AnthropicContinuationStateSchema.parse({
                ...state,
                messages: compactApiStateItems(
                    state.messages,
                    (messages) => ({...state, messages}),
                ),
            }) as TState;
        case 'executor_state':
            return ExecutorContinuationStateSchema.parse(state) as TState;
    }
}

function compactApiStateItems<TItem>(
    items: readonly TItem[],
    buildState: (boundedItems: TItem[]) => unknown,
): TItem[] {
    const tail = items.slice(-50);
    const preservedNewestItems: TItem[] = [];
    let stateBytes = Buffer.byteLength(JSON.stringify(buildState([])), 'utf8');
    for (let index = tail.length - 1; index >= 0; index -= 1) {
        const item = tail[index];
        const separatorBytes = preservedNewestItems.length > 0 ? 1 : 0;
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
        if (stateBytes + separatorBytes + itemBytes > MAX_API_CONTINUATION_STATE_BYTES) {
            if (preservedNewestItems.length === 0) preservedNewestItems.push(item);
            break;
        }
        preservedNewestItems.unshift(item);
        stateBytes += separatorBytes + itemBytes;
    }
    return preservedNewestItems;
}

function normalizePersistedState(value: unknown, continuationId: string): LlmContinuationState {
    const result = z.discriminatedUnion('kind', [
        OpenAiContinuationStateSchema,
        AnthropicContinuationStateSchema,
        ExecutorContinuationStateSchema,
    ]).safeParse(value);
    if (!result.success) {
        throw new LlmContinuationIntegrityError(continuationId, 'state contract is invalid');
    }
    return result.data;
}

function assertStateMatchesAccess(
    usage: LlmContinuationUsage,
    access: LlmContinuationAccess,
    state: LlmContinuationState,
): void {
    if (state.kind === 'openai_responses_input') {
        if (access.provider !== 'codex' || access.runtimeMode !== 'api') {
            throw new Error('OpenAI continuation state requires Codex API access.');
        }
    } else if (state.kind === 'anthropic_messages') {
        if (access.provider !== 'claude' || access.runtimeMode !== 'api') {
            throw new Error('Anthropic continuation state requires Claude API access.');
        }
    } else if (access.runtimeMode !== 'cli') {
        throw new Error('Executor state is only valid for CLI continuations.');
    }
    if (
        (usage === 'formation_seed' || usage === 'formation_attempt')
        && access.runtimeMode !== 'api'
    ) {
        throw new Error('Memory formation only supports direct API continuations.');
    }
    if (usage !== 'interactive' && access.bindingDigest === null) {
        throw new Error(`${usage} continuations require an exact binding digest.`);
    }
}

function assertParentCompatible(input: {
    parent: LlmContinuationSnapshot;
    usage: Exclude<LlmContinuationUsage, 'formation_seed'>;
    access: LlmContinuationAccess;
    stateKind: LlmContinuationStateKind;
}): void {
    const expectedUsage = sourceUsageForTarget(input.usage);
    if (input.parent.usage !== expectedUsage) {
        throw new LlmContinuationBindingMismatchError(input.parent.id, 'usage');
    }
    assertAccess(input.parent.id, input.access, input.parent.access);
    if (input.parent.state.kind !== input.stateKind) {
        throw new LlmContinuationBindingMismatchError(input.parent.id, 'state kind');
    }
}

function assertAccess(
    continuationId: string,
    expected: LlmContinuationAccess,
    actual: LlmContinuationAccess,
): void {
    if (expected.provider !== actual.provider) {
        throw new LlmContinuationProviderMismatchError(
            continuationId,
            expected.provider,
            actual.provider,
        );
    }
    const fields: ReadonlyArray<Exclude<keyof LlmContinuationAccess, 'provider'>> = [
        'model',
        'runtimeMode',
        'principalUserId',
        'credentialOwnerUserId',
        'teamId',
        'credentialSource',
        'credentialFingerprint',
        'bindingDigest',
        'compatibilityDigest',
    ];
    for (const field of fields) {
        if (expected[field] !== actual[field]) {
            throw new LlmContinuationBindingMismatchError(continuationId, field);
        }
    }
}

function sameAccess(left: LlmContinuationAccess, right: LlmContinuationAccess): boolean {
    return left.provider === right.provider
        && left.model === right.model
        && left.runtimeMode === right.runtimeMode
        && left.principalUserId === right.principalUserId
        && left.credentialOwnerUserId === right.credentialOwnerUserId
        && left.teamId === right.teamId
        && left.credentialSource === right.credentialSource
        && left.credentialFingerprint === right.credentialFingerprint
        && left.bindingDigest === right.bindingDigest
        && left.compatibilityDigest === right.compatibilityDigest;
}

function sourceUsageForTarget(
    usage: Exclude<LlmContinuationUsage, 'formation_seed'>,
): Exclude<LlmContinuationUsage, 'formation_attempt'> {
    return usage === 'formation_attempt' ? 'formation_seed' : usage;
}

function assertStateSize(state: LlmContinuationState, stateJson: string): void {
    if (
        state.kind !== 'executor_state'
        && Buffer.byteLength(stateJson, 'utf8') > MAX_API_CONTINUATION_STATE_BYTES
    ) {
        throw new Error('API continuation state exceeds the bounded persistence limit.');
    }
}

function digest(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function normalizeRequired(value: string, label: string): string {
    const normalized = value.trim();
    if (!normalized) throw new Error(`${label} is required.`);
    return normalized;
}

function normalizeContinuationId(value: string): string {
    return ContinuationIdSchema.parse(value);
}

function normalizeNullable(value: string | null | undefined): string | null {
    const normalized = value?.trim();
    return normalized ? normalized : null;
}

function assertFutureExpiration(expiresAt: Date, now: Date): void {
    requireValidDate(expiresAt, 'expiresAt');
    if (expiresAt <= now) throw new Error('Continuation expiry must be in the future.');
}

function requireValidDate(value: Date, label: string): Date {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
        throw new Error(`Continuation ${label} is invalid.`);
    }
    return value;
}

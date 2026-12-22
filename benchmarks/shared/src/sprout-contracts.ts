import {z} from 'zod';

export const TokenUsageSchema = z.looseObject({
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

const PreparationHitSchema = z.looseObject({
    entity: z.string(),
    id: z.string(),
    score: z.number(),
    included: z.boolean(),
    data: z.record(z.string(), z.unknown()).optional(),
});

export const MemoryPreparationTraceSchema = z.looseObject({
    status: z.enum(['disabled', 'skipped', 'completed', 'unavailable']),
    query: z.string().nullable().optional(),
    entities: z.array(z.string()).nullable().optional(),
    limit: z.number().int().positive().nullable().optional(),
    maxBytes: z.number().int().positive().nullable().optional(),
    hitCount: z.number().int().nonnegative().default(0),
    includedCount: z.number().int().nonnegative().default(0),
    omittedCount: z.number().int().nonnegative().default(0),
    candidateBytes: z.number().int().nonnegative().default(0),
    topicalInjectedBytes: z.number().int().nonnegative().optional(),
    injectedBytes: z.number().int().nonnegative().default(0),
    hits: z.array(PreparationHitSchema).default([]),
    standingHitCount: z.number().int().nonnegative().default(0),
    standingIncludedCount: z.number().int().nonnegative().default(0),
    standingOmittedCount: z.number().int().nonnegative().default(0),
    standingCandidateBytes: z.number().int().nonnegative().default(0),
    standingInjectedBytes: z.number().int().nonnegative().default(0),
    standingHits: z.array(PreparationHitSchema).default([]),
    projectionHitCount: z.number().int().nonnegative().optional(),
    projectionIncludedCount: z.number().int().nonnegative().optional(),
    projectionOmittedCount: z.number().int().nonnegative().optional(),
    projectionCandidateBytes: z.number().int().nonnegative().optional(),
    projectionInjectedBytes: z.number().int().nonnegative().optional(),
    projectionHits: z.array(PreparationHitSchema).optional(),
    reason: z.string().nullable().optional(),
});
export type MemoryPreparationTrace = z.infer<typeof MemoryPreparationTraceSchema>;

export const EvalRunResponseSchema = z.looseObject({
    result: z.string(),
    continuationId: z.string().nullable(),
    runId: z.number().int().positive().nullable(),
    tokenUsage: TokenUsageSchema.nullable(),
    requestedRuntimeMode: z.enum(['configured', 'agent']),
    actualRuntimeMode: z.enum(['direct', 'agent']).nullable(),
    memoryPreparation: MemoryPreparationTraceSchema.optional(),
});
export type EvalRunResponse = z.infer<typeof EvalRunResponseSchema>;

export const EvalConversationReplayResponseSchema = z.looseObject({
    turnId: z.string().min(1),
    runId: z.number().int().positive(),
    continuationId: z.string().min(1),
    memoryPreparation: MemoryPreparationTraceSchema,
    result: z.string().min(1),
    tokenUsage: TokenUsageSchema.nullable(),
    completion: z.object({
        mode: z.enum(['importedAssistant', 'generateAssistant']),
    }).strict(),
});
export type EvalConversationReplayResponse = z.infer<
    typeof EvalConversationReplayResponseSchema
>;

export const EvalConversationAuthorsProvisionResponseSchema = z.object({
    authors: z.array(z.object({
        userId: z.string().trim().min(1).max(256).regex(/^eval:/u),
        teamId: z.string().trim().min(1).max(256).regex(/^eval(?::|$)/u),
        displayName: z.string().trim().min(1).max(256).nullable(),
        timezone: z.string().trim().min(1).max(128).nullable(),
        admin: z.boolean(),
        identities: z.array(z.object({
            provider: z.enum(['slack', 'telegram', 'jira', 'webhook', 'internal']),
            externalId: z.string().trim().min(1).max(512),
        }).strict()).max(16),
    }).strict()).min(1).max(64),
}).strict();
export type EvalConversationAuthorsProvisionResponse = z.infer<
    typeof EvalConversationAuthorsProvisionResponseSchema
>;

export const MemoryRecallTargetRefSchema = z.looseObject({
    entity: z.string(),
    id: z.string(),
});
export type MemoryRecallTargetRef = z.infer<typeof MemoryRecallTargetRefSchema>;

export const MemoryRecallTelemetrySchema = z.looseObject({
    callIndex: z.number().int().nonnegative(),
    targets: z.array(MemoryRecallTargetRefSchema).default([]),
    resolved: z.array(MemoryRecallTargetRefSchema).default([]),
    missing: z.array(MemoryRecallTargetRefSchema).default([]),
    // Recalled hits in response order; the overlay truncates the list, and a server
    // without the ordered-hit telemetry omits it entirely.
    hits: z.array(MemoryRecallTargetRefSchema).default([]),
    hitCount: z.number().int().nonnegative().default(0),
    relationCount: z.number().int().nonnegative().default(0),
    omitted: z.looseObject({
        hits: z.number().int().nonnegative().default(0),
        relations: z.number().int().nonnegative().default(0),
        contract: z.boolean().default(false),
    }).default({hits: 0, relations: 0, contract: false}),
    bytes: z.looseObject({
        response: z.number().int().nonnegative().default(0),
        budget: z.number().int().nonnegative().default(0),
    }).default({response: 0, budget: 0}),
});
export type MemoryRecallTelemetry = z.infer<typeof MemoryRecallTelemetrySchema>;

export const EvalTraceToolCallSchema = z.looseObject({
    id: z.number().int().positive(),
    runId: z.number().int().positive().nullable(),
    agentName: z.string(),
    toolName: z.string(),
    params: z.unknown(),
    response: z.unknown(),
    status: z.string(),
    errorType: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    createdAt: z.string(),
});
export type EvalTraceToolCall = z.infer<typeof EvalTraceToolCallSchema>;

export const EvalTraceSchema = z.looseObject({
    run: z.looseObject({
        id: z.number().int().positive(),
        status: z.string(),
        agent: z.string().optional(),
        model: z.string().nullable().optional(),
        reasoningEffort: z.string().nullable().optional(),
        continuationId: z.string().nullable().optional(),
    }),
    continuation: z.looseObject({
        continuationId: z.string(),
        decodedText: z.string().optional(),
    }).nullable().default(null),
    toolCalls: z.array(EvalTraceToolCallSchema).default([]),
    // Present only in the sprout-memory overlay image; a plain sprout:eval server
    // omits it, and the check layer reports telemetry as unavailable instead of
    // failing the parse.
    memoryRecall: z.array(MemoryRecallTelemetrySchema).default([]),
});
export type EvalTrace = z.infer<typeof EvalTraceSchema>;

export const MemoryFormationAdmissionTelemetrySchema = z.looseObject({
    status: z.enum(['admitted', 'deferred', 'skipped']),
    reason: z.string().nullable().default(null),
    recordedAt: z.string(),
    availableAt: z.string().nullable().default(null),
});
export type MemoryFormationAdmissionTelemetry = z.infer<
    typeof MemoryFormationAdmissionTelemetrySchema
>;

export const MemoryFormationPhaseTelemetrySchema = z.looseObject({
    phase: z.enum(['extraction', 'reconciliation', 'consolidation']),
    provider: z.string(),
    model: z.string(),
    tokens: z.looseObject({
        input: z.number().nonnegative().nullable(),
        cachedInput: z.number().nonnegative().nullable(),
        output: z.number().nonnegative().nullable(),
    }),
    tokenUsageComplete: z.boolean(),
    durationMs: z.number().nonnegative().default(0),
});
export type MemoryFormationPhaseTelemetry = z.infer<
    typeof MemoryFormationPhaseTelemetrySchema
>;

const EvalFormationEvidenceRegistrySchema = z.looseObject({
    version: z.literal(1),
    entries: z.array(z.looseObject({
        kind: z.enum(['message', 'agent_run']),
        ref: z.string(),
        sourceType: z.string().optional(),
        sessionId: z.string().optional(),
        messageId: z.string().optional(),
        sessionNumber: z.number().int().positive().optional(),
        messageNumber: z.number().int().positive().optional(),
        role: z.enum(['system', 'assistant', 'user']).optional(),
        observedAt: z.string().optional(),
        contentDigest: z.string().optional(),
        author: z.looseObject({
            ref: z.string(),
            platform: z.string(),
            externalId: z.string(),
        }).optional(),
    })),
});

export const EvalFormationResponseSchema = z.looseObject({
    status: z.enum(['missing', 'queued', 'deferred', 'running', 'completed', 'failed']),
    sourceRunId: z.number().int().positive(),
    jobId: z.string().uuid().optional(),
    curatorVersion: z.string().optional(),
    reconcileModel: z.string().optional(),
    sourceModel: z.string().optional(),
    sourceReasoningEffort: z.string().nullable().optional(),
    memoryDefinitionDigest: z.string().optional(),
    attempts: z.number().int().nonnegative().optional(),
    evidenceRegistry: EvalFormationEvidenceRegistrySchema.optional(),
    candidates: z.array(z.looseObject({
        ref: z.string(),
        entity: z.string(),
        evidenceRefs: z.array(z.string()).default([]),
        subjectRefs: z.array(z.string()).default([]),
        externalEvidence: z.array(z.unknown()).default([]),
    })).default([]),
    decisions: z.array(z.looseObject({
        ref: z.string(),
        action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
        reason: z.enum(['changed', 'wrong']).optional(),
    })).default([]),
    records: z.array(z.looseObject({
        ref: z.string(),
        action: z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']),
        outcome: z.enum([
            'added',
            'updated',
            'invalidated',
            'noop',
            'blocked_foreign',
            'unknown_target',
            'unknown_claim',
        ]),
        reason: z.enum(['changed', 'wrong']).optional(),
    })).default([]),
    publishedEntryCount: z.number().int().nonnegative().nullable().default(null),
    errorCode: z.string().nullable().default(null),
    errorMessage: z.string().nullable().default(null),
    startedAt: z.string().nullable().default(null),
    finishedAt: z.string().nullable().default(null),
    admission: MemoryFormationAdmissionTelemetrySchema.nullable().default(null),
    phases: z.array(MemoryFormationPhaseTelemetrySchema).default([]),
});
export type EvalFormationResponse = z.infer<typeof EvalFormationResponseSchema>;

export const EvalFormationDrainJobSchema = z.object({
    jobId: z.string().uuid(),
    sourceRunId: z.number().int().positive(),
    conversationKey: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    sourceTurnJobIds: z.array(z.string().uuid()).min(2).max(32),
    status: z.enum(['queued', 'deferred', 'running', 'completed', 'failed']),
    consolidationModel: z.string().min(1),
    reconcileModel: z.string().min(1),
    sourceModel: z.string().min(1),
    attempts: z.number().int().nonnegative(),
    publishedEntryCount: z.number().int().nonnegative().nullable(),
    errorCode: z.string().nullable(),
    createdAt: z.iso.datetime({offset: true}),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
}).strict();

export const EvalFormationDrainResponseSchema = z.object({
    now: z.iso.datetime({offset: true}),
    consolidation: z.object({
        queued: z.number().int().nonnegative(),
        scanIterations: z.number().int().positive(),
    }).strict().nullable(),
    formation: z.object({
        claimed: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        iterations: z.number().int().positive(),
    }).strict().nullable(),
    jobs: z.array(EvalFormationDrainJobSchema).max(200),
    jobsTruncated: z.boolean(),
}).strict();
export type EvalFormationDrainResponse = z.infer<typeof EvalFormationDrainResponseSchema>;

export const EvalMemoryEntrySchema = z.looseObject({
    entity: z.string(),
    id: z.string(),
    system: z.looseObject({
        claimAttribute: z.string().nullable(),
    }),
    data: z.record(z.string(), z.unknown()),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type EvalMemoryEntry = z.infer<typeof EvalMemoryEntrySchema>;

export const EvalMemoryQueryResponseSchema = z.looseObject({
    entries: z.array(EvalMemoryEntrySchema),
    entryCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
});
export type EvalMemoryQueryResponse = z.infer<typeof EvalMemoryQueryResponseSchema>;

export const BenchPrincipalSchema = z.looseObject({
    userId: z.string().min(1),
    teamId: z.string().min(1),
});
export type BenchPrincipal = z.infer<typeof BenchPrincipalSchema>;

export const BenchSeedResponseSchema = z.looseObject({
    graphId: z.string(),
    nodes: z.array(z.looseObject({
        ref: z.string(),
        entity: z.string(),
        id: z.string(),
    })),
    relations: z.array(z.looseObject({
        ref: z.string().nullable(),
        type: z.string(),
        id: z.string(),
        fromId: z.string(),
        toId: z.string(),
    })).default([]),
    tombstones: z.array(z.looseObject({
        ref: z.string(),
        id: z.string(),
    })).default([]),
    recordedCheckpoint: z.string().nullable().default(null),
});
export type BenchSeedResponse = z.infer<typeof BenchSeedResponseSchema>;

export const BenchSnapshotNodeSchema = z.looseObject({
    entity: z.string(),
    id: z.string(),
    data: z.record(z.string(), z.unknown()),
    system: z.record(z.string(), z.unknown()),
    meta: z.looseObject({
        version: z.number().int().nonnegative().optional(),
        createdAt: z.string().optional(),
        updatedAt: z.string().optional(),
        deletedAt: z.string().nullable().optional(),
        validFrom: z.string().nullable().optional(),
        validTo: z.string().nullable().optional(),
    }),
});
export type BenchSnapshotNode = z.infer<typeof BenchSnapshotNodeSchema>;

export const BenchSnapshotRelationSchema = z.looseObject({
    kind: z.string(),
    id: z.string(),
    fromEntity: z.string(),
    fromId: z.string(),
    toEntity: z.string(),
    toId: z.string(),
    props: z.record(z.string(), z.unknown()).default({}),
});
export type BenchSnapshotRelation = z.infer<typeof BenchSnapshotRelationSchema>;

export const BenchSnapshotTombstoneSchema = z.looseObject({
    id: z.string(),
    entity: z.string(),
    keyDigest: z.string(),
    reason: z.string(),
    createdAt: z.string(),
});
export type BenchSnapshotTombstone = z.infer<typeof BenchSnapshotTombstoneSchema>;

export const BenchSnapshotResponseSchema = z.looseObject({
    graphId: z.string(),
    capturedAt: z.string(),
    recordedCheckpoint: z.string().nullable().default(null),
    nodes: z.array(BenchSnapshotNodeSchema),
    relations: z.array(BenchSnapshotRelationSchema).default([]),
    tombstones: z.array(BenchSnapshotTombstoneSchema).default([]),
    counts: z.looseObject({
        nodes: z.number().int().nonnegative(),
        relations: z.number().int().nonnegative(),
        tombstones: z.number().int().nonnegative(),
    }),
});
export type BenchSnapshotResponse = z.infer<typeof BenchSnapshotResponseSchema>;

export const BenchDrainResponseSchema = z.looseObject({
    admission: z.looseObject({
        reconciled: z.number().int().nonnegative(),
    }).nullable().default(null),
    consolidation: z.looseObject({
        queued: z.number().int().nonnegative(),
        scanIterations: z.number().int().positive(),
    }).nullable().default(null),
    formation: z.looseObject({
        claimed: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        iterations: z.number().int().nonnegative(),
    }).nullable().default(null),
    retention: z.record(z.string(), z.number()).nullable().default(null),
    jobs: z.array(z.looseObject({
        sourceRunId: z.number().int().positive(),
        status: z.enum(['queued', 'deferred', 'running', 'completed', 'failed', 'missing']),
    })).default([]),
});
export type BenchDrainResponse = z.infer<typeof BenchDrainResponseSchema>;

export const BenchFaultsResponseSchema = z.looseObject({
    embedding: z.looseObject({
        mode: z.enum(['healthy', 'fail', 'timeout']),
        failuresRemaining: z.number().int().nonnegative().nullable().default(null),
        latencyMs: z.number().int().nonnegative().default(0),
    }),
    memoryDatabase: z.looseObject({
        mode: z.enum(['healthy', 'unavailable']),
    }),
});
export type BenchFaultsResponse = z.infer<typeof BenchFaultsResponseSchema>;

export const BenchChannelEventResponseSchema = z.looseObject({
    turnId: z.string().min(1),
    runId: z.number().int().positive(),
    continuationId: z.string().min(1),
    requestedRuntimeMode: z.literal('configured'),
    actualRuntimeMode: z.literal('direct'),
    memoryPreparation: MemoryPreparationTraceSchema,
    result: z.string(),
    tokenUsage: TokenUsageSchema.nullable(),
    completion: z.object({
        mode: z.enum(['importedAssistant', 'generateAssistant']),
    }).strict(),
    channel: z.looseObject({
        kind: z.enum(['dm', 'channel', 'thread']),
        provider: z.enum(['slack', 'telegram', 'jira', 'webhook']),
        channelId: z.string(),
        threadId: z.string().nullable().default(null),
        bound: z.boolean(),
    }),
});
export type BenchChannelEventResponse = z.infer<typeof BenchChannelEventResponseSchema>;

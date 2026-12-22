import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {z} from 'zod';
import type {
    LlmExecutor,
    LlmRunContext,
    LlmRunResult,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {
    CredentialManagerService,
} from '../../../src/features/identity/auth/credential-manager.service';
import {
    assertMemoryCandidateBodiesMatchContract,
} from '../../../src/features/memory/formation/memory-formation-candidates';
import {
    MemoryFormationCuratorService,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    sanitizedCuratorValidationIssues,
} from '../../../src/features/memory/formation/memory-formation-curator-repair';
import {
    buildBoundedMemoryFormationSourceMaterial,
} from '../../../src/features/memory/formation/memory-formation-material';
import {
    compileMemoryFormationWireContract,
    MemoryFormationWireContractError,
} from '../../../src/features/memory/formation/memory-formation-wire-contract';
import {
    MEMORY_CURATOR_VERSION,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    type MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {compileMemoryCandidateContract} from '../../../src/features/memory/memory-candidate-compiler';
import type {
    MemoryEntityRegistryService,
} from '../../../src/features/memory/memory-entity-registry.service';
import type {
    MemoryGraphDefinitions,
} from '../../../src/features/memory/memory-graph-definitions';
import {
    buildEntityDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import {
    MemoryEvidenceRegistrySchema,
} from '../../../src/shared/contracts/memory-evidence';
import {CORE_ENTITIES} from '../../../packages/core/src/entities/core-entities';

const MAX_CANDIDATES = 15;
const PRODUCTION_NOTE_DEFINITIONS = productionNoteDefinitions();

void test('canonical candidate diagnostics retain the original batch index', () => {
    const contract = canonicalContract();
    const opaqueInvalidCategory = 'raw-secret-category-8ab33b';
    const input = {
        candidates: [canonicalNote('valid-note', 'fact'), {
            ...canonicalNote('invalid-note', 'fact'),
            data: {
                title: 'MBA programs to research',
                body: 'Research the University of Florida and Arizona State University.',
                category: opaqueInvalidCategory,
                tags: ['education'],
            },
        }],
    };

    const error = captureError(() => assertMemoryCandidateBodiesMatchContract(contract, input));
    assert.ok(error instanceof z.ZodError);
    const issues = sanitizedCuratorValidationIssues(
        error,
        contract.jsonSchema,
        wireContract().jsonSchema,
    );

    assert.ok(issues.some((issue) => (
        issue.path === '$.candidates[1].data.category'
        && issue.code === 'schema_invalid_value'
    )), JSON.stringify(issues));
    assert.doesNotMatch(JSON.stringify(issues), new RegExp(opaqueInvalidCategory, 'u'));
});

void test('wire payload diagnostics retain candidate and relation indexes', () => {
    const wire = wireContract();
    const canonical = canonicalContract();
    const opaquePayload = 'raw-source-value-f91c20';
    const invalidCandidatePayload = captureError(() => wire.parse({
        candidates: [wireNote('first-note'), {
            ...wireNote('second-note'),
            dataJson: `{"title":"${opaquePayload}`,
        }],
    }));
    assert.ok(invalidCandidatePayload instanceof MemoryFormationWireContractError);
    assert.deepEqual(
        invalidCandidatePayload.path,
        ['candidates', 1, 'dataJson'],
    );
    const candidateIssues = sanitizedCuratorValidationIssues(
        invalidCandidatePayload,
        canonical.jsonSchema,
        wire.jsonSchema,
    );
    assert.deepEqual(candidateIssues, [{
        path: '$.candidates[1].dataJson',
        code: 'wire_invalid_payload_json',
        expected: 'valid JSON text for one payload object',
    }]);

    const invalidRelationPayload = captureError(() => wire.parse({
        candidates: [wireNote('first-note'), {
            ...wireNote('second-note'),
            relations: [wireRelation(null), wireRelation(`{"detail":"${opaquePayload}`)],
        }],
    }));
    assert.ok(invalidRelationPayload instanceof MemoryFormationWireContractError);
    assert.deepEqual(
        invalidRelationPayload.path,
        ['candidates', 1, 'relations', 1, 'relationDataJson'],
    );
    const relationIssues = sanitizedCuratorValidationIssues(
        invalidRelationPayload,
        canonical.jsonSchema,
        wire.jsonSchema,
    );
    assert.deepEqual(relationIssues, [{
        path: '$.candidates[1].relations[1].relationDataJson',
        code: 'wire_invalid_payload_json',
        expected: 'valid JSON text for one payload object',
    }]);
    assert.doesNotMatch(
        JSON.stringify({candidateIssues, relationIssues}),
        new RegExp(opaquePayload, 'u'),
    );
});

void test('curator retains a production Note supported by authorized assistant evidence', async () => {
    const assistantContent = 'Research the University of Florida and Arizona State University.';
    const userContent = 'Which MBA programs should I research?';
    const evidenceRegistry = MemoryEvidenceRegistrySchema.parse({
        version: 1,
        entries: [{
            kind: 'message',
            ref: 'source:m1',
            sourceType: 'longmemeval',
            sessionId: 'longmemeval-session-1',
            messageId: 'longmemeval-message-1',
            sessionNumber: 1,
            messageNumber: 1,
            role: 'user',
            observedAt: '2026-08-10T09:00:00.000Z',
            contentDigest: sha256(userContent),
            author: {
                ref: 'subject:a1',
                platform: 'longmemeval',
                externalId: 'participant-1',
                canonicalUserId: 'requesting-user',
            },
        }, {
            kind: 'message',
            ref: 'source:m2',
            sourceType: 'longmemeval',
            sessionId: 'longmemeval-session-1',
            messageId: 'longmemeval-message-2',
            sessionNumber: 1,
            messageNumber: 2,
            role: 'assistant',
            observedAt: '2026-08-10T09:00:01.000Z',
            contentDigest: sha256(assistantContent),
        }],
    });
    const sourceMaterial = buildBoundedMemoryFormationSourceMaterial([{
        role: 'user',
        content: userContent,
        evidenceRefs: ['source:m1'],
    }, {
        role: 'assistant',
        content: assistantContent,
        evidenceRefs: ['source:m2'],
    }]);
    assert.ok(sourceMaterial !== null);
    const executor = new StaticExecutor(JSON.stringify({
        candidates: [{
            ...wireNote('mba-program-recommendations'),
            dataJson: JSON.stringify({
                title: 'MBA programs to research',
                body: assistantContent,
                category: 'fact',
                tags: ['education', 'mba'],
            }),
            attribute: 'mba_program_recommendations',
            evidenceRefs: ['source:m2'],
        }],
    }));
    const job = formationJob(sourceMaterial, evidenceRegistry);

    const result = await createCurator(executor)
        .curate(job, 1, new AbortController().signal);

    assert.equal(executor.calls.length, 1);
    assert.match(executor.calls[0]?.prompt ?? '', /source:m2 author=unknown role=assistant/u);
    assert.deepEqual(JSON.parse(result.candidatesJson), {
        candidates: [{
            ref: 'mba-program-recommendations',
            entity: 'Note',
            data: {
                title: 'MBA programs to research',
                body: assistantContent,
                category: 'fact',
                tags: ['education', 'mba'],
            },
            attribute: 'mba_program_recommendations',
            relations: [],
            evidenceRefs: ['source:m2'],
            externalEvidence: [],
            subject: {kind: 'team'},
        }],
    });
});

function canonicalNote(ref: string, category: string): Readonly<Record<string, unknown>> {
    return {
        ref,
        entity: 'Note',
        data: {
            title: 'MBA programs to research',
            body: 'Research the University of Florida and Arizona State University.',
            category,
            tags: ['education'],
        },
        attribute: 'mba_program_recommendations',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
    };
}

function wireNote(ref: string): Readonly<Record<string, unknown>> {
    return {
        ref,
        entity: 'Note',
        dataJson: JSON.stringify({
            title: 'MBA programs to research',
            body: 'Research two programs.',
            category: 'fact',
            tags: [],
        }),
        attribute: 'mba_program_recommendations',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
        personLink: null,
        scalar: null, observation: null,
    };
}

function wireRelation(relationDataJson: string | null): Readonly<Record<string, unknown>> {
    return {
        relation: 'relatesTo',
        direction: 'out',
        target: {candidateRef: 'first-note'},
        relationDataJson,
    };
}

function canonicalContract() {
    return compileMemoryCandidateContract(PRODUCTION_NOTE_DEFINITIONS, {
        maxCandidates: MAX_CANDIDATES,
        maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
        sourceReferences: true,
    });
}

function wireContract() {
    return compileMemoryFormationWireContract(PRODUCTION_NOTE_DEFINITIONS, {
        maxCandidates: MAX_CANDIDATES,
        maxSerializedBytes: MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    });
}

function productionNoteDefinitions(): MemoryGraphDefinitions {
    const descriptor = CORE_ENTITIES.find(({name}) => name === 'Note');
    if (descriptor === undefined) throw new Error('The production Note entity is unavailable.');
    const note = buildEntityDefinition('@sprout/core', descriptor, () => undefined);
    return Object.freeze({
        activationDigest: 'production-note',
        entities: new Map([[note.name, note]]),
        relations: new Map(),
    });
}

function formationJob(
    sourceMaterial: NonNullable<MemoryFormationJob['sourceMaterial']>,
    evidenceRegistry: NonNullable<MemoryFormationJob['evidenceRegistry']>,
): MemoryFormationJob {
    const now = new Date('2026-08-10T09:00:02.000Z');
    return {
        id: randomUUID(),
        jobKind: 'turn',
        observationKey: 'longmemeval:turn:1',
        curatorVersion: MEMORY_CURATOR_VERSION,
        extractionModel: 'gpt-extract',
        reconcileModel: 'gpt-reconcile',
        sourceRunId: 42,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: ['Note'], maxImportance: 1},
        teamId: 'source-team',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial,
        evidenceRegistry,
        source: {
            provider: 'openai',
            model: 'gpt-source',
            reasoningEffort: null,
            llmParameters: null,
        },
        requestingUserId: 'requesting-user',
        credentialOwnerUserId: 'credential-owner',
        credentialSource: 'team',
        memoryDefinitionDigest: canonicalContract().memoryDefinitionDigest,
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'worker',
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: now,
        finishedAt: null,
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
    };
}

function createCurator(executor: LlmExecutor): MemoryFormationCuratorService {
    const credentials = {
        getCredentialForBinding: async () => ({
            accessToken: 'test-access-token',
            ownerUserId: 'credential-owner',
            source: 'team' as const,
        }),
    } as unknown as CredentialManagerService;
    const definitions = {
        collect: () => PRODUCTION_NOTE_DEFINITIONS,
    } as unknown as MemoryEntityRegistryService;
    return new MemoryFormationCuratorService(executor, credentials, definitions, {
        findExistingSubjectRefsForFormation: async () => [],
    });
}

class StaticExecutor implements LlmExecutor {
    readonly calls: Array<Readonly<{prompt: string; context: LlmRunContext}>> = [];

    constructor(private readonly output: string) {}

    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        this.calls.push({prompt, context});
        return {output: this.output, sessionId: null};
    }
}

function captureError(operation: () => unknown): unknown {
    try {
        operation();
    } catch (error) {
        return error;
    }
    assert.fail('Expected operation to throw.');
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

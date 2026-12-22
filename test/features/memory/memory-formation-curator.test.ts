import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {z} from 'zod';
import type {
    LlmExecutor,
    LlmRunContext,
    LlmRunResult,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {RunTokenUsage} from '../../../src/shared/contracts/app.types';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import type {
    CredentialManagerService,
} from '../../../src/features/identity/auth/credential-manager.service';
import {
    MEMORY_CURATOR_AGENT_CONFIG,
    MemoryFormationCuratorService,
    MemoryFormationPermanentError,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    MemoryFormationModelOutputError,
    memoryFormationFailedModelError,
    memoryFormationFailedModelUsage,
} from '../../../src/features/memory/formation/memory-formation-model-output';
import {
    MEMORY_CURATOR_VERSION,
    MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS,
    MEMORY_FORMATION_MAX_CANDIDATE_BYTES,
    MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
    type MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {compileMemoryCandidateContract} from '../../../src/features/memory/memory-candidate-compiler';
import {MemoryCandidateBatchEnvelopeSchema} from '../../../src/features/memory/memory-candidate';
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
    isOpenAiStrictResponseSchemaSupported,
} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {
    resolveLlmInstructionBundle,
} from '../../../src/features/agents/llm/internal/llm-instructions';
import {
    curatorValidationDiagnostic,
} from '../../../src/features/memory/formation/memory-formation-curator-repair';

const FACT_DEFINITION = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://test/formation-fact',
    name: 'Fact',
    description: 'A durable fact used by the formation curator test.',
    schema: z.object({statement: z.string().min(1)}).strict(),
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {},
}), () => undefined);
const NOTE_DEFINITION = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://test/formation-note',
    name: 'Note',
    description: 'A reusable attributed note used by the formation curator test.',
    schema: z.object({
        title: z.string().min(1),
        body: z.string().min(1),
        category: z.enum(['fact', 'decision', 'preference', 'convention', 'incident']),
        tags: z.array(z.string()).default([]),
    }).strict(),
    preview: {title: {kind: 'claim'}, summaryField: 'body'},
    claim: {},
}), () => undefined);
const DEFINITIONS: MemoryGraphDefinitions = {
    activationDigest: 'test-activation',
    entities: new Map([
        [FACT_DEFINITION.name, FACT_DEFINITION],
        [NOTE_DEFINITION.name, NOTE_DEFINITION],
    ]),
    relations: new Map(),
};
const TEMPORAL_FACT_DEFINITION = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://test/formation-temporal-fact',
    name: 'Fact',
    description: 'A dated assertion used by the calendar resolver test.',
    schema: z.object({
        statement: z.string().min(1),
        validAt: z.iso.datetime({offset: true}).optional(),
        relativeAnchor: z.string().min(1).optional(),
    }).strict().refine(
        (value) => value.validAt === undefined || value.relativeAnchor === undefined,
        {path: ['relativeAnchor'], message: 'resolved and unresolved time are exclusive'},
    ),
    preview: {title: {kind: 'claim'}, summaryField: 'statement'},
    claim: {effectiveAtField: 'validAt'},
}), () => undefined);
const EPISODE_DEFINITION = buildEntityDefinition('@sprout/test', defineEntity({
    id: 'sprout://test/formation-episode',
    name: 'Episode',
    description: 'A dated occurrence used by the calendar resolver test.',
    schema: z.object({
        title: z.string().min(1),
        summary: z.string().min(1),
        occurredAt: z.iso.datetime({offset: true}).optional(),
        timePrecision: z.enum(['day']).optional(),
        timeDescription: z.string().min(1).optional(),
    }).strict().refine(
        (value) => value.occurredAt !== undefined || value.timeDescription !== undefined,
        {path: ['occurredAt'], message: 'an occurrence needs resolved or unresolved time'},
    ),
    preview: {title: {kind: 'field', field: 'title'}, summaryField: 'summary'},
}), () => undefined);
const TEMPORAL_DEFINITIONS: MemoryGraphDefinitions = {
    activationDigest: 'test-temporal-activation',
    entities: new Map([
        [TEMPORAL_FACT_DEFINITION.name, TEMPORAL_FACT_DEFINITION],
        [EPISODE_DEFINITION.name, EPISODE_DEFINITION],
    ]),
    relations: new Map(),
};

void test('curator uses encrypted job material with a distinct extraction model and no continuation', async () => {
    const executor = new CapturingExecutor();
    const credentials = new FakeCredentials();
    const curator = createCurator(executor, credentials, DEFINITIONS);
    const job = formationJobWithSourceGenerationControls();

    const result = await curator.curate(job, 2, new AbortController().signal);

    assert.deepEqual(result, {
        candidatesJson: '{"candidates":[]}',
        candidateCount: 0,
        droppedCandidateCount: 0,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        tokenUsage: null,
        tokenUsageComplete: false,
    });
    assert.deepEqual(credentials.calls, [{
        provider: 'openai',
        requestingUserId: 'requesting-user',
        binding: {ownerUserId: 'credential-owner', source: 'team'},
    }]);
    assert.equal(executor.calls.length, 1);
    const call = executor.calls[0];
    assert.ok(call);
    assert.equal(call.context.mode, 'direct');
    assert.equal(call.context.provider, 'openai');
    assert.equal(call.context.model, 'gpt-extract');
    assert.notEqual(call.context.model, job.source.model);
    assert.notEqual(call.context.model, job.reconcileModel);
    assert.equal(call.context.reasoningEffort, undefined);
    assert.equal(call.context.llmParameters, undefined);
    assert.equal(call.context.maxOutputTokens, MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS);
    assert.equal(call.context.teamId, 'source-team');
    assert.equal(call.context.llmCredentialOwnerUserId, 'credential-owner');
    assert.equal(call.context.llmCredentialSource, 'team');
    assert.equal(call.context.sessionId, undefined);
    assert.deepEqual(call.context.continuation, {kind: 'disabled'});
    assert.equal(call.context.continuationBinding, undefined);
    assert.deepEqual(call.context.mcpToolNames, []);
    assert.deepEqual(call.context.externalMcpServers, []);
    assert.deepEqual(call.context.mcpToolGrants, []);
    assert.deepEqual(call.context.mcpToolDefinitions, []);
    assert.equal(call.context.mcpBoundIntegrationCredentials?.size, 0);
    assert.deepEqual(call.context.mcpAgentConfig?.tools, []);
    assert.deepEqual(call.context.mcpAgentConfig?.requiredIntegrations, []);
    assert.equal(call.context.mcpAgentConfig?.delegation?.delegable, false);
    assert.equal(
        MEMORY_CURATOR_AGENT_CONFIG.runtime.limits?.maxStructuredOutputBytes,
        MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES,
    );
    const responseSchema = call.context.responseSchema;
    const responseContract = call.context.responseContract;
    assert.ok(responseSchema);
    assert.ok(responseContract);
    assert.equal(isOpenAiStrictResponseSchemaSupported(responseSchema), true);
    const instructionBundle = resolveLlmInstructionBundle({
        systemPrompt: call.context.systemPrompt,
        responseContract,
        responseSchema,
        responseSchemaType: 'worker',
    });
    assert.equal(instructionBundle.responseContractSource, 'explicit');
    assert.doesNotMatch(instructionBundle.compiledInstructions, /\$schema/u);
    assert.match(call.context.systemPrompt ?? '', /Make every claim atomic and self-contained/u);
    assert.match(call.context.systemPrompt ?? '', /completeness pass over every user-authored message/u);
    assert.match(call.context.systemPrompt ?? '', /scalar\.operation="aggregate"/u);
    assert.match(call.context.systemPrompt ?? '', /independently of its language/u);
    assert.match(call.context.systemPrompt ?? '', /repeated event or observation as an increment/u);
    assert.match(call.prompt, /SOURCE TURN \(JSONL\)/u);
    assert.match(call.prompt, /"role":"user"/u);
    assert.match(call.prompt, /Remember Atlas uses PostgreSQL/u);
    assert.match(call.prompt, /"role":"assistant"/u);
    assert.match(call.prompt, /Acknowledged/u);
    assert.match(call.prompt, /ENTITY PAYLOAD CATALOG/u);
    assert.match(call.prompt, /Fact —/u);
    assert.match(call.prompt, /Return only the JSON object required by the response schema/u);
});

void test('curator decodes the compact wire response before returning canonical candidates', async () => {
    const executor = new CapturingExecutor();
    executor.resultOverride = executor.resultWithOutput(JSON.stringify({
        candidates: [{
            ref: 'fact-1',
            entity: 'Fact',
            dataJson: JSON.stringify({statement: 'Atlas uses PostgreSQL.'}),
            attribute: 'database',
            subject: {kind: 'team'},
            relations: [],
            evidenceRefs: [],
            externalEvidence: [],
            personLink: null,
            scalar: null, observation: null,
        }],
    }));
    const curator = createCurator(executor, new FakeCredentials(), DEFINITIONS);

    const result = await curator.curate(formationJob(), 1, new AbortController().signal);

    assert.equal(result.candidateCount, 1);
    assert.equal(result.droppedCandidateCount, 0);
    assert.equal(result.modelCallCount, 1);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 0);
    assert.deepEqual(JSON.parse(result.candidatesJson), {
        candidates: [{
            ref: 'fact-1',
            entity: 'Fact',
            data: {statement: 'Atlas uses PostgreSQL.'},
            attribute: 'database',
            relations: [],
            evidenceRefs: [],
            externalEvidence: [],
            subject: {kind: 'team'},
        }],
    });
});

for (const jobKind of ['turn', 'consolidation'] as const) {
    void test(`${jobKind} curator preserves team, personal and object subjects from the same reporting author`, async () => {
        const executor = new CapturingExecutor();
        const subject = {entity: 'Fact', id: 'existing-runbook-record'};
        const content = 'I reaffirm our team setting: Atlas uses MySQL. I personally prefer short release notes. The recorded runbook has been reviewed.';
        const otherContent = 'I will review the release notes.';
        const messages = [content, otherContent].map((text, index) => ({
            role: 'user' as const,
            content: text,
            evidenceRefs: [`source:m${index + 1}`],
            truncated: false,
            ...(jobKind === 'consolidation' ? {turnIndex: index + 1} : {}),
        }));
        const storedBytes = Buffer.byteLength(content) + Buffer.byteLength(otherContent);
        const job: MemoryFormationJob = {
            ...formationJob(),
            jobKind,
            sourceMaterial: {version: 1, messages, originalBytes: storedBytes, storedBytes, truncated: false},
            evidenceRegistry: {
                version: 1,
                entries: [content, otherContent].map((text, index) => ({
                    kind: 'message' as const,
                    ref: `source:m${index + 1}`,
                    sourceType: 'slack',
                    sessionId: 'shared-session',
                    messageId: `message-${index + 1}`,
                    sessionNumber: 1,
                    messageNumber: index + 1,
                    role: 'user' as const,
                    contentDigest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
                    author: {
                        ref: `subject:a${index + 1}`,
                        platform: 'slack',
                        externalId: `U${index + 1}`,
                    },
                })),
            },
        };
        const common = {
            entity: 'Fact', relations: [], evidenceRefs: ['source:m1'], externalEvidence: [],
            personLink: null, scalar: null, observation: null,
        };
        executor.resultOverride = executor.resultWithOutput(JSON.stringify({candidates: [{
            ...common, ref: 'team-setting', attribute: 'database:Atlas',
            dataJson: JSON.stringify({statement: 'Atlas uses MySQL.'}),
            subject: {kind: 'team'},
        }, {
            ...common, ref: 'personal-preference', attribute: 'release-notes-length',
            dataJson: JSON.stringify({statement: 'The reporting author prefers short release notes.'}),
            subject: {kind: 'refs', refs: ['current_user']},
        }, {
            ...common, ref: 'object-review', attribute: 'review-state',
            dataJson: JSON.stringify({statement: 'The recorded runbook has been reviewed.'}),
            subject: {kind: 'refs', refs: [subject]},
        }, {
            ...common, ref: 'wrong-author', attribute: 'release-notes-length',
            dataJson: JSON.stringify({statement: 'The other participant prefers short release notes.'}),
            subject: {kind: 'refs', refs: ['subject:a2']},
        }]}));

        const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS, {
            findExistingSubjectRefsForFormation: async (refs) => {
                assert.deepEqual(refs, [subject]);
                return [subject];
            },
        })
            .curate(job, 1, new AbortController().signal);

        assert.equal(result.repairCount, 0);
        assert.equal(result.candidateCount, 3);
        assert.equal(result.droppedCandidateCount, 1);
        assert.deepEqual(JSON.parse(result.candidatesJson), {candidates: [{
            ref: 'team-setting', entity: 'Fact', data: {statement: 'Atlas uses MySQL.'},
            attribute: 'database:Atlas', subject: {kind: 'team'},
            relations: [], evidenceRefs: ['source:m1'], externalEvidence: [],
        }, {
            ref: 'personal-preference', entity: 'Fact',
            data: {statement: 'The reporting author prefers short release notes.'},
            attribute: 'release-notes-length', subject: {kind: 'refs', refs: ['subject:a1']},
            relations: [], evidenceRefs: ['source:m1'], externalEvidence: [],
        }, {
            ref: 'object-review', entity: 'Fact', data: {statement: 'The recorded runbook has been reviewed.'},
            attribute: 'review-state', subject: {kind: 'refs', refs: [subject]},
            relations: [], evidenceRefs: ['source:m1'], externalEvidence: [],
        }]});
        const call = executor.calls[0];
        assert.ok(call);
        assert.equal(executor.calls.length, 1);
        assert.match(call.context.systemPrompt ?? '', /keeps subject\.kind="team" when a user states, repeats, or corrects it/u);
        assert.match(call.context.systemPrompt ?? '', /cite the reporting message in evidenceRefs/u);
        assert.match(call.context.systemPrompt ?? '', /keeps its supported person as subject even in a team conversation/u);
        assert.match(call.prompt, /separately from its evidence author/u);
        assert.match(call.prompt, /cite that person's message in evidenceRefs without automatically using its author in subject\.refs/u);
        assert.match(call.prompt, /claim about a concrete object keeps its supported object reference/u);
        assert.match(call.prompt, /neither becomes team-wide because the conversation is shared/u);
        assert.ok(call.prompt.includes(JSON.stringify(content)));
        assert.match(call.prompt, /source:m1 author=subject:a1/u);
        assert.match(call.prompt, /source:m2 author=subject:a2/u);
        assert.deepEqual(call.context.continuation, {kind: 'disabled'});
    });

    void test(`${jobKind} curator retains a fresh user reaffirmation while filtering the assistant's recalled copy`, async () => {
        for (const reaffirmed of [true, false]) {
            const executor = new CapturingExecutor();
            const messages = [{role: 'user' as const, content: reaffirmed
                ? 'I reaffirm that our team uses MySQL for Atlas.'
                : 'What database does earlier memory say our team uses for Atlas?'},
            {role: 'assistant' as const, content: 'The earlier memory says our team uses MySQL for Atlas.'}]
                .map((message, index) => ({...message, evidenceRefs: [`source:m${index + 1}`], truncated: false,
                    ...(jobKind === 'consolidation' ? {turnIndex: 1} : {})}));
            const storedBytes = messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0);
            const job: MemoryFormationJob = {...formationJob(), jobKind,
                sourceMaterial: {version: 1, messages, originalBytes: storedBytes, storedBytes, truncated: false},
                evidenceRegistry: {version: 1, entries: messages.map((message, index) => ({
                    kind: 'message' as const, ref: `source:m${index + 1}`, sourceType: 'slack',
                    sessionId: 'reaffirmation-session', messageId: `message-${index + 1}`,
                    sessionNumber: 1, messageNumber: index + 1, role: message.role,
                    contentDigest: `sha256:${createHash('sha256').update(message.content).digest('hex')}`,
                    author: {ref: `subject:a${index + 1}`, platform: 'slack', externalId: index === 0 ? 'U1' : 'B1'},
                }))},
            };
            const common = {entity: 'Fact', attribute: 'database:Atlas', subject: {kind: 'team'},
                dataJson: JSON.stringify({statement: 'Our team uses MySQL for Atlas.'}),
                relations: [], externalEvidence: [], personLink: null, scalar: null};
            executor.resultOverride = executor.resultWithOutput(JSON.stringify({candidates: [
                ...(reaffirmed ? [{...common, ref: 'user-reaffirmation', evidenceRefs: ['source:m1'], observation: null}] : []),
                {...common, ref: 'assistant-retelling', evidenceRefs: ['source:m2'], observation: 'recalled'},
            ]}));

            const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
                .curate(job, 1, new AbortController().signal);
            const retained = MemoryCandidateBatchEnvelopeSchema.parse(JSON.parse(result.candidatesJson) as unknown);
            assert.equal(result.repairCount, 0);
            assert.equal(result.droppedCandidateCount, 1);
            assert.equal(result.candidateCount, reaffirmed ? 1 : 0);
            assert.deepEqual(retained.candidates.map(({ref}) => ref), reaffirmed ? ['user-reaffirmation'] : []);
            if (reaffirmed) {
                assert.deepEqual(retained.candidates[0]?.evidenceRefs, ['source:m1']);
                assert.deepEqual(retained.candidates[0]?.subject, {kind: 'team'});
            }
            const call = executor.calls[0];
            assert.ok(call);
            assert.equal(executor.calls.length, 1);
            assert.match(call.context.systemPrompt ?? '', /reaffirmation is supported evidence even when its value is unchanged/u);
            assert.match(call.context.systemPrompt ?? '', /Do not mark that user assertion as recalled merely because the assistant also repeats it/u);
            assert.match(call.context.systemPrompt ?? '', /quotation of earlier memory without reaffirming its content/u);
            assert.match(call.prompt, /An unchanged user assertion still goes to reconciliation/u);
            assert.match(call.prompt, /Assistant-only retellings and quotations of earlier memory without reaffirmation do not supply fresh evidence/u);
            assert.ok(call.prompt.includes(JSON.stringify(messages[0]!.content)));
            assert.match(call.prompt, /source:m1 author=subject:a1 role=user/u);
            assert.match(call.prompt, /source:m2 author=subject:a2 role=assistant/u);
        }
    });
}

void test('curator resolves an unresolved calendar anchor before canonical validation', async () => {
    const executor = new CapturingExecutor();
    executor.resultOverride = executor.resultWithOutput(JSON.stringify({
        candidates: [{
            ref: 'atlas-deploy',
            entity: 'Episode',
            dataJson: JSON.stringify({
                title: 'Atlas deploy',
                summary: 'Вчера задеплоили Atlas.',
                timeDescription: 'вчера',
            }),
            attribute: null,
            subject: null,
            relations: [],
            evidenceRefs: ['source:m1'],
            externalEvidence: [],
            personLink: null,
            scalar: null, observation: null,
        }],
    }));
    const curator = createCurator(executor, new FakeCredentials(), TEMPORAL_DEFINITIONS);

    const result = await curator.curate(
        temporalFormationJob(),
        1,
        new AbortController().signal,
    );

    assert.deepEqual(JSON.parse(result.candidatesJson), {
        candidates: [{
            ref: 'atlas-deploy',
            entity: 'Episode',
            data: {
                title: 'Atlas deploy',
                summary: 'Вчера задеплоили Atlas.',
                timeDescription: 'вчера',
                occurredAt: '2026-09-02T09:00:00.000Z',
                timePrecision: 'day',
            },
            relations: [],
            evidenceRefs: ['source:m1'],
            externalEvidence: [],
        }],
    });
    assert.match(
        executor.calls[0]?.context.systemPrompt ?? '',
        /Never calculate calendar-relative dates yourself/u,
    );
    assert.equal(MEMORY_CURATOR_VERSION, 'memory-curator-v16');
});

void test('curator repairs a model ISO that omitted the relative source anchor', async () => {
    const executor = new CapturingExecutor();
    const candidate = {
        ref: 'atlas-deploy',
        entity: 'Episode',
        attribute: null,
        subject: null,
        relations: [],
        evidenceRefs: ['source:m1'],
        externalEvidence: [],
        personLink: null,
        scalar: null, observation: null,
    };
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({
            candidates: [{
                ...candidate,
                dataJson: JSON.stringify({
                    title: 'Atlas deploy',
                    summary: 'Atlas was deployed.',
                    occurredAt: '2026-09-01T12:00:00.000Z',
                    timePrecision: 'day',
                }),
            }],
        })),
        executor.resultWithOutput(JSON.stringify({
            candidates: [{
                ...candidate,
                dataJson: JSON.stringify({
                    title: 'Atlas deploy',
                    summary: 'Вчера задеплоили Atlas.',
                    timeDescription: 'вчера',
                }),
            }],
        })),
    );

    const result = await createCurator(
        executor,
        new FakeCredentials(),
        TEMPORAL_DEFINITIONS,
    ).curate(temporalFormationJob(), 1, new AbortController().signal);

    assert.equal(executor.calls.length, 2);
    assert.match(
        executor.calls[1]?.prompt ?? '',
        /path=\$\.candidates\[0\]\.data\.timeDescription code=schema_custom/u,
    );
    assert.equal(result.modelCallCount, 2);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 1);
    const stored = JSON.parse(result.candidatesJson) as {
        candidates: readonly Readonly<{data: Readonly<Record<string, unknown>>}>[];
    };
    assert.equal(stored.candidates[0]?.data.occurredAt, '2026-09-02T09:00:00.000Z');
});

void test('curator accepts an assistant education recommendation as a team-scoped fact Note', async () => {
    const executor = new CapturingExecutor();
    executor.resultOverride = executor.resultWithOutput(JSON.stringify({
        candidates: [{
            ref: 'mba-program-recommendations',
            entity: 'Note',
            dataJson: JSON.stringify({
                title: 'MBA programs to research',
                body: 'Research the University of Florida and Arizona State University programs.',
                category: 'fact',
                tags: ['education', 'mba'],
            }),
            attribute: 'mba_program_recommendations',
            subject: {kind: 'team'},
            relations: [],
            evidenceRefs: [],
            externalEvidence: [],
            personLink: null,
            scalar: null, observation: null,
        }],
    }));
    const source = formationJob();
    const userContent = 'I completed a Data Science certificate last month. Which MBA should I research?';
    const assistantContent = 'Research the University of Florida and Arizona State University programs.';
    const job: MemoryFormationJob = {
        ...source,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: userContent,
                evidenceRefs: [],
                truncated: false,
            }, {
                role: 'assistant',
                content: assistantContent,
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: Buffer.byteLength(userContent) + Buffer.byteLength(assistantContent),
            storedBytes: Buffer.byteLength(userContent) + Buffer.byteLength(assistantContent),
            truncated: false,
        },
    };

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(job, 1, new AbortController().signal);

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
            evidenceRefs: [],
            externalEvidence: [],
            subject: {kind: 'team'},
        }],
    });
    assert.match(
        executor.calls[0]?.context.systemPrompt ?? '',
        /Use subject\.kind="team" only for genuinely team-wide content/u,
    );
    assert.match(
        executor.calls[0]?.context.systemPrompt ?? '',
        /only when the selected entity payload catalog declares observedAt/u,
    );
});

void test('curator repair identifies invalid Note category, subject and attribute separately', async () => {
    const repairedCandidate = {
        ref: 'mba-program-recommendations',
        entity: 'Note',
        dataJson: JSON.stringify({
            title: 'MBA programs to research',
            body: 'Research the University of Florida and Arizona State University programs.',
            category: 'fact',
            tags: ['education'],
        }),
        attribute: 'mba_program_recommendations',
        subject: {kind: 'team'},
        relations: [],
        evidenceRefs: [],
        externalEvidence: [],
        personLink: null,
        scalar: null, observation: null,
    };
    const invalidCategory = 'unsupported-guidance-category-8ebdbe50';
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({
            candidates: [{
                ...repairedCandidate,
                attribute: null,
                subject: null,
                dataJson: JSON.stringify({
                    title: 'MBA programs to research',
                    body: 'Research two programs.',
                    category: invalidCategory,
                    tags: [],
                }),
            }],
        })),
        executor.resultWithOutput(JSON.stringify({candidates: [repairedCandidate]})),
    );

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    const repairPrompt = executor.calls[1]?.prompt ?? '';
    for (const expected of [
        'path=$.candidates[0].data.category code=schema_invalid_value '
            + 'expected=a declared enum or literal',
        'path=$.candidates[0].attribute code=schema_invalid_type '
            + 'expected=the declared field type',
        'path=$.candidates[0].subject code=schema_invalid_type '
            + 'expected=the declared field type',
    ]) {
        assert.ok(repairPrompt.includes(expected), repairPrompt);
    }
    assert.doesNotMatch(repairPrompt, /schema_invalid_union/u);
    assert.doesNotMatch(repairPrompt, new RegExp(invalidCategory, 'u'));
    assert.equal(result.candidateCount, 1);
    assert.deepEqual(JSON.parse(result.candidatesJson), {
        candidates: [{
            ref: repairedCandidate.ref,
            entity: repairedCandidate.entity,
            data: {
                title: 'MBA programs to research',
                body: 'Research the University of Florida and Arizona State University programs.',
                category: 'fact',
                tags: ['education'],
            },
            attribute: repairedCandidate.attribute,
            relations: [],
            evidenceRefs: [],
            externalEvidence: [],
            subject: {kind: 'team'},
        }],
    });
});

void test('curator repairs one invalid response with sanitized feedback and aggregates usage', async () => {
    const maliciousKey = 'malicious_source_key_487e';
    const rawOutputValue = 'raw-output-secret-487e';
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({
            candidates: [{
                ref: 'fact-invalid-extra-key',
                entity: 'Fact',
                dataJson: JSON.stringify({statement: 'A valid-looking payload.'}),
                attribute: 'database',
                subject: {kind: 'team'},
                relations: [],
                evidenceRefs: [],
                externalEvidence: [],
                personLink: null,
                scalar: null, observation: null,
                [maliciousKey]: rawOutputValue,
            }],
        }), tokenUsage(11, 3, 5, 'first')),
        executor.resultWithOutput('{"candidates":[]}', tokenUsage(13, 4, 7, 'second')),
    );

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJobWithSourceGenerationControls(), 4, new AbortController().signal);

    assert.equal(executor.calls.length, 2);
    const first = executor.calls[0];
    const repair = executor.calls[1];
    assert.ok(first);
    assert.ok(repair);
    assert.equal(first.context.scopeId, 'memory-formation:c0f7f1af-7895-4f16-bc2a-d37b67c70948:attempt:4');
    assert.equal(
        repair.context.scopeId,
        'memory-formation:c0f7f1af-7895-4f16-bc2a-d37b67c70948:attempt:4:repair:1',
    );
    assert.equal(repair.context.mode, first.context.mode);
    assert.equal(repair.context.provider, first.context.provider);
    assert.equal(repair.context.model, first.context.model);
    assert.equal(repair.context.systemPrompt, first.context.systemPrompt);
    assert.equal(repair.context.responseSchema, first.context.responseSchema);
    assert.equal(repair.context.responseContract, first.context.responseContract);
    assert.equal(repair.context.accessToken, first.context.accessToken);
    assert.deepEqual(repair.context.continuation, {kind: 'disabled'});
    for (const call of [first, repair]) {
        assert.equal(call.context.reasoningEffort, undefined);
        assert.equal(call.context.llmParameters, undefined);
        assert.equal(
            call.context.maxOutputTokens,
            MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS,
        );
    }
    assert.ok(repair.prompt.startsWith(`${first.prompt}\n\nVALIDATION REPAIR\n`));
    const feedback = repair.prompt.slice(first.prompt.length);
    assert.match(feedback, /path=\$\.candidates\[0\]/u);
    assert.match(feedback, /code=schema_unrecognized_keys/u);
    assert.match(feedback, /expected=only declared object keys/u);
    assert.doesNotMatch(feedback, new RegExp(maliciousKey, 'u'));
    assert.doesNotMatch(feedback, new RegExp(rawOutputValue, 'u'));
    assert.doesNotMatch(feedback, /Atlas uses PostgreSQL|provider-token-value/u);
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 24,
        cachedInputTokens: 7,
        outputTokens: 12,
        totalTokens: 36,
        cachedInputStatus: 'actual',
        cachedInputSource: 'test_cache',
        rawUsage: {
            segments: [
                {segment: 'first'},
                {segment: 'second'},
            ],
        },
    });
    assert.equal(result.tokenUsageComplete, true);
    assert.equal(result.modelCallCount, 2);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 1);
});

void test('curator repairs an invalid subject with exact safe grammar guidance and no invented replacement', async () => {
    const executor = new CapturingExecutor();
    const invalidRef = 'private-source-id-74d2';
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({candidates: [{
            ref: 'fact-invalid-subject', entity: 'Fact',
            dataJson: JSON.stringify({statement: 'A previously recalled fact.'}),
            attribute: 'glossary', subject: {kind: 'refs', refs: [invalidRef]},
            relations: [], evidenceRefs: [], externalEvidence: [],
            personLink: null, scalar: null, observation: 'recalled',
        }]})),
        executor.resultWithOutput(JSON.stringify({candidates: []})),
    );
    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);
    const repair = executor.calls[1]?.prompt ?? '';
    assert.match(repair, /path=\$\.candidates\[0\]\.subject\.refs\[0\]/u);
    assert.match(repair, /expected=current_user, an exact registered subject:aN author token, an existing \{entity,id\} node reference, or a same-batch \{candidateRef\}/u);
    assert.doesNotMatch(repair, new RegExp(invalidRef, 'u'));
    assert.equal(executor.calls.length, 2);
    assert.equal(result.repairCount, 1);
    assert.equal(result.candidateCount, 0);
});

void test('curator repairs a phantom concrete subject before reconciliation and preserves task scope', async () => {
    const executor = new CapturingExecutor();
    const invalidSubject = {entity: 'Fact', id: 'invented-task-id-8f92'};
    const candidate = {
        ref: 'task-status', entity: 'Fact',
        dataJson: JSON.stringify({statement: 'Team task ISSUE-123 is DONE.'}),
        attribute: 'task-status:ISSUE-123', subject: {kind: 'refs', refs: [invalidSubject]},
        relations: [], evidenceRefs: [], externalEvidence: [],
        personLink: null, scalar: null, observation: 'current',
    };
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({candidates: [candidate]})),
        executor.resultWithOutput(JSON.stringify({candidates: [{...candidate, subject: {kind: 'team'}}]})),
    );
    let reads = 0;
    const job = formationJob();
    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS, {
        findExistingSubjectRefsForFormation: async (refs, context) => {
            reads += 1;
            assert.deepEqual(refs, [invalidSubject]);
            assert.equal(context.teamId, job.teamId);
            assert.equal(context.userId, job.requestingUserId);
            assert.equal(context.parentRunId, job.sourceRunId);
            return [];
        },
    }).curate(job, 1, new AbortController().signal);
    assert.equal(reads, 1);
    assert.equal(result.repairCount, 1);
    const repaired = JSON.parse(result.candidatesJson) as {candidates: {subject: unknown; attribute: string}[]};
    assert.deepEqual(repaired.candidates[0]?.subject, {kind: 'team'});
    assert.equal(repaired.candidates[0]?.attribute, 'task-status:ISSUE-123');
    const prompt = executor.calls[1]?.prompt ?? '';
    assert.match(prompt, /subject\.refs\[0\] code=schema_custom expected=current_user/u);
    assert.doesNotMatch(prompt, /invented-task-id-8f92/u);
});

void test('curator preserves a verified current concrete subject without repairing its identity', async () => {
    const executor = new CapturingExecutor();
    const subject = {entity: 'Fact', id: 'existing-context-record'};
    executor.outcomes.push(executor.resultWithOutput(JSON.stringify({candidates: [{
        ref: 'verified-subject', entity: 'Fact',
        dataJson: JSON.stringify({statement: 'The existing context has been reviewed.'}),
        attribute: 'review-state', subject: {kind: 'refs', refs: [subject]},
        relations: [], evidenceRefs: [], externalEvidence: [],
        personLink: null, scalar: null, observation: null,
    }]})));
    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS, {
        findExistingSubjectRefsForFormation: async (refs) => {
            assert.deepEqual(refs, [subject]);
            return [subject];
        },
    }).curate(formationJob(), 1, new AbortController().signal);
    assert.equal(result.repairCount, 0);
    assert.equal(executor.calls.length, 1);
    const retained = JSON.parse(result.candidatesJson) as {candidates: {subject: unknown}[]};
    assert.deepEqual(retained.candidates[0]?.subject, {kind: 'refs', refs: [subject]});
});

void test('curator marks a repaired result incomplete when either model call omits usage', async () => {
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput('{"candidates":[{"ref":"invalid"}]}'),
        executor.resultWithOutput(
            '{"candidates":[]}',
            tokenUsage(13, 4, 7, 'reported-repair'),
        ),
    );

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    assert.deepEqual(result.tokenUsage, {
        inputTokens: 13,
        cachedInputTokens: 4,
        outputTokens: 7,
    });
    assert.equal(result.tokenUsageComplete, false);
    assert.equal(result.modelCallCount, 2);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 1);
});

void test('curator stops after one invalid repair response and keeps the durable error static', async () => {
    const firstRawValue = 'first-invalid-value-7f0a';
    const secondRawValue = 'second-invalid-value-b911';
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput(JSON.stringify({
            candidates: [{ref: firstRawValue}],
        }), tokenUsage(4, 0, 1, 'first-invalid')),
        executor.resultWithOutput(JSON.stringify({
            candidates: [{ref: secondRawValue}],
        }), tokenUsage(5, 0, 3, 'second-invalid')),
        executor.resultWithOutput('{"candidates":[]}'),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            assert.ok(underlying instanceof MemoryFormationModelOutputError);
            assert.equal(underlying.code, 'memory_formation_curator_output_invalid');
            assert.equal(underlying.message, 'Memory curator output was invalid.');
            assert.equal(underlying.originalCause, undefined);
            const diagnostic = curatorValidationDiagnostic(underlying);
            assert.ok(diagnostic !== null);
            assert.match(diagnostic, /"path":"\$\.candidates\[0\]\.entity"/u);
            assert.match(diagnostic, /"code":"schema_invalid_type"/u);
            assert.match(diagnostic, /"expected":"the declared field type"/u);
            assert.doesNotMatch(underlying.message, new RegExp(firstRawValue, 'u'));
            assert.doesNotMatch(underlying.message, new RegExp(secondRawValue, 'u'));
            assert.doesNotMatch(diagnostic, new RegExp(firstRawValue, 'u'));
            assert.doesNotMatch(diagnostic, new RegExp(secondRawValue, 'u'));
            assert.deepEqual(memoryFormationFailedModelUsage(error)?.tokenUsage, {
                inputTokens: 9,
                cachedInputTokens: 0,
                outputTokens: 4,
                totalTokens: 13,
                cachedInputStatus: 'zero',
                cachedInputSource: 'test_cache',
                rawUsage: {segments: [{segment: 'first-invalid'}, {segment: 'second-invalid'}]},
            });
            assert.equal(memoryFormationFailedModelUsage(error)?.tokenUsageComplete, true);
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCount, 2);
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCountComplete, true);
            assert.equal(memoryFormationFailedModelUsage(error)?.repairCount, 1);
            return true;
        },
    );
    assert.equal(executor.calls.length, 2);
    assert.doesNotMatch(executor.calls[1]?.prompt ?? '', new RegExp(firstRawValue, 'u'));
});

void test('curator does not locally retry a provider failure', async () => {
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        new Error('Provider failure with raw-source-like-value'),
        executor.resultWithOutput('{"candidates":[]}'),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            assert.ok(underlying instanceof MemoryFormationModelOutputError);
            assert.equal(underlying.code, 'memory_formation_curator_output_provider_failed');
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCount, 1);
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCountComplete, true);
            assert.equal(memoryFormationFailedModelUsage(error)?.tokenUsageComplete, false);
            assert.equal(memoryFormationFailedModelUsage(error)?.repairCount, 0);
            return true;
        },
    );
    assert.equal(executor.calls.length, 1);
});

void test('curator counts provider retries inside one executor run', async () => {
    const usage = tokenUsage(20, 5, 6, 'schema-retry-total');
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const first = await reserveProviderDispatch(context, 0);
            assert.ok(first);
            await context.providerBudget?.settle(first, tokenUsage(8, 2, 2, 'first'));
            const second = await reserveProviderDispatch(context, 1);
            assert.ok(second);
            await context.providerBudget?.settle(second, tokenUsage(12, 3, 4, 'second'));
            return {
                output: '{"candidates":[]}',
                sessionId: null,
                tokenUsage: usage,
            };
        },
    };

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    assert.equal(result.modelCallCount, 2);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 0);
    assert.equal(result.tokenUsageComplete, true);
});

void test('curator fails token completeness closed when executor usage disagrees with hooks', async () => {
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context, 0);
            assert.ok(attemptId);
            await context.providerBudget?.settle(
                attemptId,
                tokenUsage(10, 2, 3, 'hook'),
            );
            return {
                output: '{"candidates":[]}',
                sessionId: null,
                tokenUsage: tokenUsage(11, 2, 3, 'executor'),
            };
        },
    };

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    assert.equal(result.modelCallCount, 1);
    assert.equal(result.modelCallCountComplete, true);
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 3,
    });
    assert.equal(result.tokenUsageComplete, false);
});

void test('curator repair returns cumulative settled usage when executor aggregation disagrees', async () => {
    let call = 0;
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context, call);
            assert.ok(attemptId);
            call += 1;
            if (call === 1) {
                await context.providerBudget?.settle(
                    attemptId,
                    tokenUsage(5, 1, 2, 'hook-first'),
                );
                return {
                    output: '{"candidates":[{"ref":"invalid"}]}',
                    sessionId: null,
                    tokenUsage: tokenUsage(5, 1, 2, 'executor-first'),
                };
            }
            await context.providerBudget?.settle(
                attemptId,
                tokenUsage(7, 2, 3, 'hook-repair'),
            );
            return {
                output: '{"candidates":[]}',
                sessionId: null,
                tokenUsage: tokenUsage(8, 2, 3, 'executor-repair'),
            };
        },
    };

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    assert.equal(result.modelCallCount, 2);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 1);
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 12,
        cachedInputTokens: 3,
        outputTokens: 5,
    });
    assert.equal(result.tokenUsageComplete, false);
});

void test('curator retains settled usage when the executor fails after dispatch', async () => {
    const settledUsage = tokenUsage(14, 3, 5, 'settled-before-failure');
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context, 0);
            assert.ok(attemptId);
            await context.providerBudget?.settle(attemptId, settledUsage);
            throw new Error('executor failed after provider response');
        },
    };

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'curator',
                tokenUsage: {inputTokens: 14, cachedInputTokens: 3, outputTokens: 5},
                tokenUsageComplete: true,
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
            });
            return true;
        },
    );
});

void test('curator reports an exact zero for a hook-observed preflight failure', async () => {
    const preflight = new Error('provider request was not dispatched');
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context, 0);
            assert.ok(attemptId);
            await context.providerBudget?.release(attemptId);
            throw preflight;
        },
    };

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'curator',
                tokenUsage: null,
                tokenUsageComplete: true,
                modelCallCount: 0,
                modelCallCountComplete: true,
                repairCount: 0,
            });
            return true;
        },
    );
});

void test('curator treats an executor failure without hooks as an incomplete lower bound', async () => {
    const executor: LlmExecutor = {
        async run() {
            throw new Error('uninstrumented preflight failure');
        },
    };

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'curator',
                tokenUsage: null,
                tokenUsageComplete: false,
                modelCallCount: 0,
                modelCallCountComplete: false,
                repairCount: 0,
            });
            return true;
        },
    );
});

void test('a provider failure during repair retains the known first-call usage', async () => {
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput(
            '{"candidates":[{"ref":"invalid"}]}',
            tokenUsage(17, 2, 3, 'invalid-before-provider'),
        ),
        new Error('repair provider failed'),
        executor.resultWithOutput('{"candidates":[]}'),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            assert.ok(underlying instanceof MemoryFormationModelOutputError);
            assert.equal(underlying.code, 'memory_formation_curator_output_provider_failed');
            assert.match(
                curatorValidationDiagnostic(underlying) ?? '',
                /"path":"\$\.candidates\[0\]\.entity"/u,
            );
            assert.deepEqual(
                memoryFormationFailedModelUsage(error)?.tokenUsage,
                {inputTokens: 17, cachedInputTokens: 2, outputTokens: 3},
            );
            assert.equal(memoryFormationFailedModelUsage(error)?.tokenUsageComplete, false);
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCount, 2);
            assert.equal(memoryFormationFailedModelUsage(error)?.modelCallCountComplete, true);
            assert.equal(memoryFormationFailedModelUsage(error)?.repairCount, 1);
            return true;
        },
    );
    assert.equal(executor.calls.length, 2);
});

void test('curator does not locally retry after cancellation', async () => {
    const abort = new Error('formation cancelled');
    const controller = new AbortController();
    const executor = new CapturingExecutor();
    executor.onCall = (callCount) => {
        if (callCount === 1) controller.abort(abort);
    };
    executor.outcomes.push(
        executor.resultWithOutput('{"candidates":[{"ref":"invalid"}]}'),
        executor.resultWithOutput('{"candidates":[]}'),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, controller.signal),
        (error: unknown) => memoryFormationFailedModelError(error) === abort,
    );
    assert.equal(executor.calls.length, 1);
});

void test('wire escaping may exceed the canonical batch cap without losing a valid candidate', async () => {
    const statement = '"'.repeat(20_000);
    const executor = new CapturingExecutor();
    const output = JSON.stringify({
        candidates: [{
            ref: 'fact-escaped',
            entity: 'Fact',
            dataJson: JSON.stringify({statement}),
            attribute: 'quoted-value',
            subject: {kind: 'team'},
            relations: [],
            evidenceRefs: [],
            externalEvidence: [],
            personLink: null,
            scalar: null, observation: null,
        }],
    });
    assert.ok(Buffer.byteLength(output) > MEMORY_FORMATION_MAX_CANDIDATE_BYTES);
    assert.ok(Buffer.byteLength(output) < MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES);
    executor.resultOverride = executor.resultWithOutput(output);

    const result = await createCurator(executor, new FakeCredentials(), DEFINITIONS)
        .curate(formationJob(), 1, new AbortController().signal);

    assert.equal(result.candidateCount, 1);
    assert.ok(Buffer.byteLength(result.candidatesJson) <= MEMORY_FORMATION_MAX_CANDIDATE_BYTES);
    const parsed = JSON.parse(result.candidatesJson) as {
        candidates: readonly Readonly<{data: Readonly<{statement: string}>}>[];
    };
    assert.equal(parsed.candidates[0]?.data.statement, statement);
});

void test('curator rejects output above the raw wire cap with a static safe error', async () => {
    const executor = new CapturingExecutor();
    executor.resultOverride = executor.resultWithOutput(
        'x'.repeat(MEMORY_FORMATION_MAX_WIRE_OUTPUT_BYTES + 1),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            return underlying instanceof MemoryFormationModelOutputError
                && underlying.code === 'memory_formation_curator_output_too_large'
                && underlying.message === 'Memory curator output exceeded the configured byte limit.';
        },
    );
    assert.equal(executor.calls.length, 1);
});

void test('curator retries known entities with invalid candidate bodies instead of losing them', async () => {
    const invalidCandidates = [{
        dataJson: JSON.stringify({wrong: 'Atlas uses PostgreSQL.'}),
        subject: {kind: 'team'},
    }, {
        dataJson: JSON.stringify({statement: 'Atlas uses PostgreSQL.'}),
        subject: null,
    }];
    for (const invalid of invalidCandidates) {
        const executor = new CapturingExecutor();
        executor.resultOverride = executor.resultWithOutput(JSON.stringify({
            candidates: [{
                ref: 'fact-1',
                entity: 'Fact',
                attribute: 'database',
                relations: [],
                evidenceRefs: [],
                externalEvidence: [],
                personLink: null,
                scalar: null, observation: null,
                ...invalid,
            }],
        }));

        await assert.rejects(
            createCurator(executor, new FakeCredentials(), DEFINITIONS)
                .curate(formationJob(), 1, new AbortController().signal),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                return underlying instanceof MemoryFormationModelOutputError
                    && underlying.code === 'memory_formation_curator_output_invalid';
            },
        );
    }
});

void test('consolidation jobs use the multi-turn prompt without a provider continuation', async () => {
    const executor = new CapturingExecutor();
    const curator = createCurator(executor, new FakeCredentials(), DEFINITIONS);
    const source = formationJobWithSourceGenerationControls();

    await curator.curate({
        ...source,
        jobKind: 'consolidation',
        conversationKey: `sha256:${'b'.repeat(64)}`,
        sourceTurnJobIds: [randomUUID(), randomUUID()],
        sourceMaterial: source.sourceMaterial === null ? null : {
            ...source.sourceMaterial,
            messages: source.sourceMaterial.messages.map((message, index) => ({
                ...message,
                turnIndex: index + 1,
            })),
        },
    }, 1, new AbortController().signal);

    const call = executor.calls[0];
    assert.ok(call);
    assert.match(call.context.systemPrompt ?? '', /conversation consolidation phase/u);
    assert.match(call.context.systemPrompt ?? '', /one coherent Decision/u);
    assert.match(call.prompt, /SOURCE TURNS \(JSONL\)/u);
    assert.match(call.prompt, /"turn":1/u);
    assert.deepEqual(call.context.continuation, {kind: 'disabled'});
    assert.equal(call.context.reasoningEffort, undefined);
    assert.equal(call.context.llmParameters, undefined);
    assert.equal(call.context.maxOutputTokens, MEMORY_FORMATION_EXTRACTION_MAX_OUTPUT_TOKENS);
});

void test('curator rejects definition drift before resolving credentials or invoking the model', async () => {
    const executor = new CapturingExecutor();
    const credentials = new FakeCredentials();
    const curator = createCurator(executor, credentials, DEFINITIONS);

    await assert.rejects(
        curator.curate(
            {...formationJob(), memoryDefinitionDigest: `sha256:${'b'.repeat(64)}`},
            1,
            new AbortController().signal,
        ),
        (error: unknown) => error instanceof MemoryFormationPermanentError
            && error.code === 'memory_definition_changed',
    );
    assert.equal(credentials.calls.length, 0);
    assert.equal(executor.calls.length, 0);
});

void test('current definition digest is resolved without credentials or a model call', () => {
    const executor = new CapturingExecutor();
    const credentials = new FakeCredentials();
    const curator = createCurator(executor, credentials, DEFINITIONS);

    assert.equal(
        curator.currentDefinitionDigest(formationJob()),
        compileMemoryCandidateContract(DEFINITIONS).memoryDefinitionDigest,
    );
    assert.equal(credentials.calls.length, 0);
    assert.equal(executor.calls.length, 0);
});

void test('an empty formation catalog is a permanent configuration error', async () => {
    const emptyDefinitions: MemoryGraphDefinitions = {
        activationDigest: 'empty',
        entities: new Map(),
        relations: new Map(),
    };
    const executor = new CapturingExecutor();
    const credentials = new FakeCredentials();
    const job = {
        ...formationJob(),
        memoryDefinitionDigest: compileMemoryCandidateContract(emptyDefinitions)
            .memoryDefinitionDigest,
    };

    await assert.rejects(
        createCurator(executor, credentials, emptyDefinitions)
            .curate(job, 1, new AbortController().signal),
        (error: unknown) => error instanceof MemoryFormationPermanentError
            && error.code === 'memory_formation_wire_contract_invalid',
    );
    assert.equal(credentials.calls.length, 0);
    assert.equal(executor.calls.length, 0);
});

void test('an oversized formation catalog is a permanent configuration error', async () => {
    const oversized = oversizedDefinitions();
    const executor = new CapturingExecutor();
    const credentials = new FakeCredentials();
    const job = {
        ...formationJob(),
        memoryDefinitionDigest: compileMemoryCandidateContract(oversized)
            .memoryDefinitionDigest,
    };

    await assert.rejects(
        createCurator(executor, credentials, oversized)
            .curate(job, 1, new AbortController().signal),
        (error: unknown) => error instanceof MemoryFormationPermanentError
            && error.code === 'memory_formation_wire_contract_invalid',
    );
    assert.equal(credentials.calls.length, 0);
    assert.equal(executor.calls.length, 0);
});

void test('curator rejects legacy jobs without encrypted source material', async () => {
    const executor = new CapturingExecutor();
    const curator = createCurator(executor, new FakeCredentials(), DEFINITIONS);

    await assert.rejects(
        curator.curate(
            {...formationJob(), sourceMaterial: null},
            1,
            new AbortController().signal,
        ),
        (error: unknown) => error instanceof MemoryFormationPermanentError
            && error.code === 'source_material_unavailable',
    );
    assert.equal(executor.calls.length, 0);
});

void test('curator fails closed if an executor allocates any provider continuation', async () => {
    for (const continuation of [{
        kind: 'fresh' as const,
        continuationId: randomUUID(),
    }, {
        kind: 'branched' as const,
        sourceContinuationId: 'unexpected-source',
        continuationId: randomUUID(),
    }]) {
        const executor = new CapturingExecutor();
        executor.resultOverride = {
            output: '{"candidates":[]}',
            sessionId: continuation.continuationId,
            continuation,
        };
        const curator = createCurator(executor, new FakeCredentials(), DEFINITIONS);

        await assert.rejects(
            curator.curate(formationJob(), 1, new AbortController().signal),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                return underlying instanceof MemoryFormationPermanentError
                    && underlying.code === 'curator_continuation_allocated';
            },
        );
        assert.equal(executor.calls.length, 1);
    }
});

void test('curator rejects a continuation allocated by the repair call without a third call', async () => {
    const executor = new CapturingExecutor();
    executor.outcomes.push(
        executor.resultWithOutput('{"candidates":[{"ref":"invalid"}]}'),
        {
            output: '{"candidates":[]}',
            sessionId: 'unexpected-repair-session',
            continuation: {
                kind: 'fresh',
                continuationId: 'unexpected-repair-session',
            },
        },
        executor.resultWithOutput('{"candidates":[]}'),
    );

    await assert.rejects(
        createCurator(executor, new FakeCredentials(), DEFINITIONS)
            .curate(formationJob(), 1, new AbortController().signal),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            return underlying instanceof MemoryFormationPermanentError
                && underlying.code === 'curator_continuation_allocated';
        },
    );
    assert.equal(executor.calls.length, 2);
});

void test('curator schema and provider failures expose only static safe errors', async () => {
    const opaqueToken = 'opaque-access-value-123456';
    for (const setup of [
        (executor: CapturingExecutor) => {
            executor.resultOverride = executor.resultWithOutput(JSON.stringify({
                candidates: [{ref: opaqueToken}],
            }));
        },
        (executor: CapturingExecutor) => {
            executor.error = new Error(`Provider rejected output near ${opaqueToken}`);
        },
    ]) {
        const executor = new CapturingExecutor();
        setup(executor);

        await assert.rejects(
            createCurator(executor, new FakeCredentials(), DEFINITIONS)
                .curate(formationJob(), 1, new AbortController().signal),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                assert.ok(underlying instanceof MemoryFormationModelOutputError);
                assert.match(
                    underlying.code,
                    /^memory_formation_curator_output_(?:invalid|provider_failed)$/u,
                );
                assert.doesNotMatch(underlying.message, /opaque-access|opaque-acc/u);
                if (underlying.code.endsWith('provider_failed')) {
                    assert.ok(underlying.originalCause instanceof Error);
                    assert.match(underlying.originalCause.message, /opaque-access/u);
                    assert.doesNotMatch(JSON.stringify(error), /opaque-access|opaque-acc/u);
                } else {
                    assert.equal(underlying.originalCause, undefined);
                }
                return true;
            },
        );
    }
});

class CapturingExecutor implements LlmExecutor {
    readonly calls: Array<{prompt: string; context: LlmRunContext}> = [];
    readonly outcomes: Array<LlmRunResult | Error> = [];
    resultOverride: LlmRunResult | null = null;
    error: Error | null = null;
    onCall: ((callCount: number) => void) | null = null;

    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        this.calls.push({prompt, context});
        const attemptId = await reserveProviderDispatch(context, this.calls.length - 1);
        try {
            this.onCall?.(this.calls.length);
            const outcome = this.outcomes.shift();
            if (outcome instanceof Error) throw outcome;
            if (this.error !== null) throw this.error;
            const result = outcome
                ?? this.resultOverride
                ?? this.resultWithOutput('{"candidates":[]}');
            await completeProviderDispatch(context, attemptId, result.tokenUsage);
            return result;
        } catch (error) {
            if (attemptId !== null) await context.providerBudget?.chargeUnknown(attemptId);
            throw error;
        }
    }

    resultWithOutput(output: string, usage?: RunTokenUsage): LlmRunResult {
        return {output, sessionId: null, ...(usage === undefined ? {} : {tokenUsage: usage})};
    }
}

async function reserveProviderDispatch(
    context: LlmRunContext,
    retry: number,
): Promise<string | null> {
    if (context.providerBudget === undefined) return null;
    return (await context.providerBudget.reserve({
        provider: context.provider ?? null,
        model: context.model ?? null,
        reasoningEffort: context.reasoningEffort ?? null,
        mode: context.mode,
        maxInputTokens: null,
        maxOutputTokens: context.maxOutputTokens ?? null,
        retry,
    })).attemptId;
}

async function completeProviderDispatch(
    context: LlmRunContext,
    attemptId: string | null,
    usage: RunTokenUsage | undefined,
): Promise<void> {
    if (attemptId === null || context.providerBudget === undefined) return;
    if (usage === undefined) {
        await context.providerBudget.chargeUnknown(attemptId);
        return;
    }
    await context.providerBudget.settle(attemptId, usage);
}

class FakeCredentials {
    readonly calls: Array<{
        provider: string;
        requestingUserId: string;
        binding: {ownerUserId: string; source: 'personal' | 'team'};
    }> = [];

    async getCredentialForBinding(
        provider: 'openai' | 'anthropic',
        requestingUserId: string,
        binding: {ownerUserId: string; source: 'personal' | 'team'},
    ) {
        this.calls.push({provider, requestingUserId, binding});
        return {
            accessToken: 'provider-token-value-123456',
            ownerUserId: binding.ownerUserId,
            source: binding.source,
        };
    }
}

function createCurator(
    executor: LlmExecutor,
    credentials: FakeCredentials,
    definitions: MemoryGraphDefinitions,
    memory: Pick<MemoryService, 'findExistingSubjectRefsForFormation'> = {
        findExistingSubjectRefsForFormation: async () => [],
    },
): MemoryFormationCuratorService {
    return new MemoryFormationCuratorService(
        executor,
        credentials as unknown as CredentialManagerService,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        memory,
    );
}

function tokenUsage(
    inputTokens: number,
    cachedInputTokens: number,
    outputTokens: number,
    segment: string,
): RunTokenUsage {
    return {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cachedInputStatus: cachedInputTokens === 0 ? 'zero' : 'actual',
        cachedInputSource: 'test_cache',
        rawUsage: {segment},
    };
}

function oversizedDefinitions(): MemoryGraphDefinitions {
    const shape: Record<string, z.ZodString> = {};
    for (let index = 0; index < 500; index += 1) {
        shape[`field${String(index).padStart(3, '0')}`] = z.string().describe(
            `A deliberately long field description ${index} ${'x'.repeat(120)}.`,
        );
    }
    const entity = buildEntityDefinition('@sprout/test', defineEntity({
        id: 'sprout://test/oversized-formation-entity',
        name: 'Oversized',
        description: 'An intentionally oversized formation test entity.',
        schema: z.object(shape).strict(),
    }), () => undefined);
    return {
        activationDigest: 'oversized',
        entities: new Map([[entity.name, entity]]),
        relations: new Map(),
    };
}

function formationJob(): MemoryFormationJob {
    const now = new Date('2026-08-10T00:00:00.000Z');
    const userContent = 'Remember Atlas uses PostgreSQL.';
    const assistantContent = 'Acknowledged.';
    const storedBytes = Buffer.byteLength(userContent) + Buffer.byteLength(assistantContent);
    return {
        id: 'c0f7f1af-7895-4f16-bc2a-d37b67c70948',
        jobKind: 'turn',
        observationKey: 'slack:event:test',
        curatorVersion: MEMORY_CURATOR_VERSION,
        extractionModel: 'gpt-extract',
        reconcileModel: 'gpt-reconcile',
        sourceRunId: 42,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: 'source-team',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: userContent,
                evidenceRefs: [],
                truncated: false,
            }, {
                role: 'assistant',
                content: assistantContent,
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: storedBytes,
            storedBytes,
            truncated: false,
        },
        source: {
            provider: 'openai',
            model: 'gpt-source',
            reasoningEffort: 'high',
            llmParameters: null,
        },
        requestingUserId: 'requesting-user',
        credentialOwnerUserId: 'credential-owner',
        credentialSource: 'team',
        memoryDefinitionDigest: compileMemoryCandidateContract(DEFINITIONS)
            .memoryDefinitionDigest,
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
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        createdAt: now,
        updatedAt: now,
    };
}

function temporalFormationJob(): MemoryFormationJob {
    const job = formationJob();
    const content = 'Вчера задеплоили Atlas.';
    const bytes = Buffer.byteLength(content, 'utf8');
    return {
        ...job,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content,
                evidenceRefs: ['source:m1'],
                truncated: false,
            }],
            originalBytes: bytes,
            storedBytes: bytes,
            truncated: false,
        },
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m1',
                sourceType: 'slack',
                sessionId: 'session-1',
                messageId: 'message-1',
                sessionNumber: 1,
                messageNumber: 1,
                role: 'user',
                observedAt: '2026-09-02T21:30:00.000Z',
                contentDigest: `sha256:${createHash('sha256')
                    .update(content, 'utf8')
                    .digest('hex')}`,
                author: {
                    ref: 'subject:a1',
                    platform: 'slack',
                    externalId: 'U1',
                    canonicalUserId: 'requesting-user',
                    timezone: 'Europe/Moscow',
                },
            }],
        },
        memoryDefinitionDigest: compileMemoryCandidateContract(TEMPORAL_DEFINITIONS)
            .memoryDefinitionDigest,
    };
}

function formationJobWithSourceGenerationControls(): MemoryFormationJob {
    const job = formationJob();
    return {
        ...job,
        source: {
            provider: 'openai',
            model: job.source.model,
            reasoningEffort: 'xhigh',
            llmParameters: {
                temperature: 0.7,
                topP: 0.8,
                maxOutputTokens: 17,
                frequencyPenalty: 0.2,
                presencePenalty: 0.1,
                seed: 42,
                stop: 'SOURCE-ONLY',
            },
        },
    };
}

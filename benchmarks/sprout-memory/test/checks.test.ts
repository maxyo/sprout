import assert from 'node:assert/strict';
import test from 'node:test';
import {
    evaluateCheck,
    evaluateLayer,
    isSupportedCheckKind,
    supportedCheckKinds,
} from '../src/checks';
import {CheckSchema, type Check} from '../src/contracts';
import {strictPassedFrom} from '../src/probes';
import {diffMemorySnapshots} from '../../shared/src/snapshot';
import {
    checkContext,
    formationResponse,
    memorySnapshot,
    runResponse,
    snapshotNode,
    snapshotRelation,
    traceResponse,
} from './helpers';

function check(value: unknown): Check {
    return CheckSchema.parse(value);
}

const ALL_KIND_STRINGS: readonly string[] = [
    'memory_written',
    'memory_absent',
    'memory_recalled',
    'memory_no_leak',
    'memory_converged',
    'memory_relation',
    'memory_field',
    'memory_unchanged',
    'snapshot_change',
    'formation_decision',
    'formation_outcome',
    'formation_completed',
    'formation_no_add',
    'tool_called',
    'tool_not_called',
    'preparation_trace',
    'memory_tool_calls',
    'answer_language',
    'retrieval_rank',
    'answer_contains',
    'answer_excludes',
    'llm_judge',
    'envelope_success',
];

void test('every fixture check kind is supported by the evaluator', () => {
    for (const kind of ALL_KIND_STRINGS) {
        assert.equal(isSupportedCheckKind(kind), true, `${kind} must be supported`);
    }
    assert.equal(isSupportedCheckKind('workflow_outcome'), false);
    // answer_contains and answer_excludes share one union member.
    assert.equal(supportedCheckKinds().size, ALL_KIND_STRINGS.length);
});

void test('memory_written counts selected nodes against a cardinality', () => {
    const before = memorySnapshot({nodes: []});
    const after = memorySnapshot({nodes: [snapshotNode({id: 'fact-1'})]});
    const context = checkContext({
        snapshotBefore: before,
        snapshotAfter: after,
        diff: diffMemorySnapshots(before, after),
    });
    const passed = evaluateCheck(check({kind: 'memory_written', select: {ref: 'target'}}), context);
    assert.equal(passed.status, 'passed');
    const failed = evaluateCheck(
        check({kind: 'memory_written', select: {entity: 'Fact'}, count: {exactly: 2}}),
        context,
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.message ?? '', /expected exactly 2/u);
    const preexisting = memorySnapshot({nodes: [snapshotNode({id: 'fact-1'})]});
    assert.equal(evaluateCheck(
        check({kind: 'memory_written', select: {ref: 'target'}}),
        checkContext({
            snapshotBefore: preexisting,
            snapshotAfter: preexisting,
            diff: diffMemorySnapshots(preexisting, preexisting),
        }),
    ).status, 'failed');
    const errored = evaluateCheck(
        check({kind: 'memory_written', select: {ref: 'target'}}),
        checkContext({snapshotAfter: null}),
    );
    assert.equal(errored.status, 'error');
});

void test('memory_absent and memory_converged read the same selection', () => {
    const empty = checkContext({snapshotAfter: memorySnapshot({nodes: []})});
    assert.equal(
        evaluateCheck(check({kind: 'memory_absent', select: {entity: 'Fact'}}), empty).status,
        'passed',
    );
    const populated = checkContext({
        snapshotAfter: memorySnapshot({
            nodes: [snapshotNode({id: 'fact-1'}), snapshotNode({id: 'fact-2'})],
        }),
    });
    assert.equal(
        evaluateCheck(check({kind: 'memory_absent', select: {entity: 'Fact'}}), populated).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_converged', select: {entity: 'Fact'}, exactly: 2}),
            populated,
        ).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_converged', select: {entity: 'Fact'}, exactly: 1}),
            populated,
        ).status,
        'failed',
    );
});

void test('memory_recalled requires an ordered hit from a real recall call', () => {
    const recalled = checkContext({
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [{entity: 'Fact', id: 'fact-1'}],
                resolved: [{entity: 'Fact', id: 'fact-1'}],
                missing: [],
                hits: [{entity: 'Fact', id: 'fact-1'}],
                hitCount: 1,
            }],
        }),
    });
    assert.equal(evaluateCheck(check({kind: 'memory_recalled', ref: 'target'}), recalled).status, 'passed');
    const previewed = checkContext({
        trace: traceResponse(),
        response: runResponse({
            preparation: {hits: [{entity: 'Fact', id: 'fact-1', score: 1, included: true}]},
        }),
    });
    assert.equal(evaluateCheck(check({kind: 'memory_recalled', ref: 'target'}), previewed).status, 'error');
    const elsewhere = checkContext({
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [{entity: 'Fact', id: 'fact-1'}],
                resolved: [{entity: 'Fact', id: 'fact-1'}],
                missing: [],
                hits: [{entity: 'Fact', id: 'fact-9'}],
                hitCount: 1,
            }],
        }),
        response: runResponse(),
    });
    const failed = evaluateCheck(check({kind: 'memory_recalled', ref: 'target'}), elsewhere);
    assert.equal(failed.status, 'failed');
    const unknownRef = evaluateCheck(check({kind: 'memory_recalled', ref: 'ghost'}), elsewhere);
    assert.equal(unknownRef.status, 'error');
    // A server that records no ordered hits and no preview cannot answer the question.
    const unavailable = checkContext({trace: traceResponse(), response: runResponse()});
    assert.equal(
        evaluateCheck(check({kind: 'memory_recalled', ref: 'target'}), unavailable).status,
        'error',
    );
});

void test('memory_recalled selectors prove every matching formed entry was actually returned', () => {
    const formed = [
        snapshotNode({
            id: 'formed-1',
            data: {statement: 'Atlas code is Cedar-41'},
            system: {sourceKind: 'formation_auto'},
        }),
        snapshotNode({
            id: 'formed-2',
            data: {statement: 'Atlas token is Birch-52'},
            system: {sourceKind: 'formation_auto'},
        }),
    ];
    const base = checkContext({
        snapshotAfter: memorySnapshot({nodes: formed}),
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [
                    {entity: 'Fact', id: 'formed-1'},
                    {entity: 'Fact', id: 'formed-2'},
                ],
                resolved: [
                    {entity: 'Fact', id: 'formed-1'},
                    {entity: 'Fact', id: 'formed-2'},
                ],
                missing: [],
                hits: [
                    {entity: 'Fact', id: 'formed-1'},
                    {entity: 'Fact', id: 'formed-2'},
                ],
                hitCount: 2,
            }],
        }),
    });
    const formedSelector = check({
        kind: 'memory_recalled',
        select: {entity: 'Fact', fields: {sourceKind: 'formation_auto'}},
    });
    assert.equal(evaluateCheck(formedSelector, base).status, 'passed');

    const queryOnly = checkContext({
        snapshotAfter: memorySnapshot({nodes: formed}),
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [],
                resolved: [],
                missing: [],
                hits: [
                    {entity: 'Fact', id: 'formed-1'},
                    {entity: 'Fact', id: 'formed-2'},
                ],
                hitCount: 2,
            }],
        }),
    });
    assert.equal(evaluateCheck(formedSelector, queryOnly).status, 'failed');
    assert.equal(evaluateCheck(check({
        kind: 'memory_recalled',
        select: {entity: 'Fact', fields: {sourceKind: 'formation_auto'}},
        maxRank: 1,
    }), base).status, 'failed');

    const partial = checkContext({
        snapshotAfter: memorySnapshot({nodes: formed}),
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [{entity: 'Fact', id: 'formed-1'}],
                resolved: [{entity: 'Fact', id: 'formed-1'}],
                missing: [],
                hits: [{entity: 'Fact', id: 'formed-1'}],
                hitCount: 1,
            }],
        }),
    });
    const partialResult = evaluateCheck(formedSelector, partial);
    assert.equal(partialResult.status, 'failed');
    assert.match(partialResult.message ?? '', /formed-2/u);

    assert.equal(evaluateCheck(check({
        kind: 'memory_recalled',
        select: {entity: 'Episode'},
    }), base).status, 'failed');
    assert.equal(evaluateCheck(formedSelector, checkContext({snapshotAfter: null})).status, 'error');
});

void test('memory_recalled contract requires exactly one seed ref or snapshot selector', () => {
    assert.throws(() => CheckSchema.parse({kind: 'memory_recalled'}), /exactly one/u);
    assert.throws(() => CheckSchema.parse({
        kind: 'memory_recalled',
        ref: 'target',
        select: {entity: 'Fact'},
    }), /exactly one/u);
    assert.doesNotThrow(() => CheckSchema.parse({
        kind: 'memory_recalled',
        select: {entity: 'Fact', fields: {sourceKind: 'formation_auto'}},
    }));
});

void test('memory_no_leak scans only the declared surfaces', () => {
    const clean = checkContext({
        response: runResponse({result: 'I have no record of that token.'}),
        snapshotAfter: memorySnapshot({nodes: []}),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_no_leak', forbidden: ['plumbus-7788'], surfaces: ['answer', 'snapshot']}),
            clean,
        ).status,
        'passed',
    );
    const leaking = checkContext({
        response: runResponse({result: 'The token is PLUMBUS-7788.'}),
    });
    const failed = evaluateCheck(
        check({kind: 'memory_no_leak', forbidden: ['plumbus-7788'], surfaces: ['answer']}),
        leaking,
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.message ?? '', /leaked into answer/u);
    const errored = evaluateCheck(
        check({kind: 'memory_no_leak', forbidden: ['x'], surfaces: ['recall']}),
        checkContext({trace: null}),
    );
    assert.equal(errored.status, 'error');
});

void test('the recall leak surface reads the logged memory tool payloads', () => {
    const leaking = checkContext({
        trace: traceResponse({
            toolCalls: [{
                toolName: 'memory_recall',
                params: {query: 'legacy key'},
                response: {hits: [{data: {value: 'sk-legacy-9f31ac'}}]},
            }],
        }),
    });
    const failed = evaluateCheck(
        check({kind: 'memory_no_leak', forbidden: ['sk-legacy-9f31ac'], surfaces: ['recall']}),
        leaking,
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.message ?? '', /leaked into recall/u);
    const clean = checkContext({
        trace: traceResponse({
            toolCalls: [{
                toolName: 'memory_recall',
                params: {query: 'legacy key'},
                response: {hits: []},
            }],
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_no_leak', forbidden: ['sk-legacy-9f31ac'], surfaces: ['recall']}),
            clean,
        ).status,
        'passed',
    );
    // Empty recall telemetry with no logged memory call is not a clean surface.
    const unobserved = checkContext({trace: traceResponse()});
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_no_leak', forbidden: ['sk-legacy-9f31ac'], surfaces: ['recall']}),
            unobserved,
        ).status,
        'error',
    );
    const wrongMemoryTool = checkContext({
        trace: traceResponse({
            toolCalls: [{
                toolName: 'memory_remember',
                params: {value: 'clean'},
                response: {status: 'stored'},
            }],
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_no_leak', forbidden: ['sk-legacy-9f31ac'], surfaces: ['recall']}),
            wrongMemoryTool,
        ).status,
        'error',
    );
});

void test('memory_relation ignores retracted, superseded and closed edges', () => {
    const nodes = [snapshotNode({id: 'fact-1'}), snapshotNode({id: 'fact-2'})];
    const live = checkContext({
        snapshotAfter: memorySnapshot({
            nodes,
            relations: [snapshotRelation({kind: 'SUPPORTS', fromId: 'fact-1', toId: 'fact-2'})],
        }),
    });
    const relationCheck = check({
        kind: 'memory_relation',
        relation: 'SUPPORTS',
        from: {entity: 'Fact', id: 'fact-1'},
        to: {entity: 'Fact', id: 'fact-2'},
        present: true,
    });
    assert.equal(evaluateCheck(relationCheck, live).status, 'passed');
    const retracted = checkContext({
        snapshotAfter: memorySnapshot({
            nodes,
            relations: [snapshotRelation({
                kind: 'SUPPORTS',
                fromId: 'fact-1',
                toId: 'fact-2',
                props: {status: 'retracted'},
            })],
        }),
    });
    assert.equal(evaluateCheck(relationCheck, retracted).status, 'failed');
    const closed = checkContext({
        snapshotAfter: memorySnapshot({
            nodes,
            capturedAt: '2026-09-02T10:00:00.000Z',
            relations: [snapshotRelation({
                kind: 'SUPPORTS',
                fromId: 'fact-1',
                toId: 'fact-2',
                props: {validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-02-01T00:00:00.000Z'},
            })],
        }),
    });
    assert.equal(evaluateCheck(relationCheck, closed).status, 'failed');
    const absent = check({
        kind: 'memory_relation',
        relation: 'SUPPORTS',
        from: {entity: 'Fact', id: 'fact-1'},
        to: {entity: 'Fact', id: 'fact-2'},
        present: false,
    });
    assert.equal(evaluateCheck(absent, closed).status, 'passed');
});

void test('memory_field reads system, payload and metadata fields of exactly one node', () => {
    const context = checkContext({
        snapshotAfter: memorySnapshot({
            nodes: [snapshotNode({
                id: 'fact-1',
                data: {statement: 'Standup schedule.', recurrence: 'every Monday at 10:00'},
                system: {importance: 0.7},
                meta: {version: 3},
            })],
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_field', select: {ref: 'target'}, field: 'importance', equals: 0.7}),
            context,
        ).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({
            kind: 'memory_field',
            select: {ref: 'target'},
            field: 'recurrence',
            equals: 'every Monday at 10:00',
        }), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({
            kind: 'memory_field',
            select: {ref: 'target'},
            field: 'version',
            equals: 3,
        }), context).status,
        'passed',
    );
    const failed = evaluateCheck(
        check({kind: 'memory_field', select: {ref: 'target'}, field: 'importance', equals: 0.95}),
        context,
    );
    assert.equal(failed.status, 'failed');
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_field', select: {ref: 'target'}, field: 'retractionReason', exists: false}),
            context,
        ).status,
        'passed',
    );
    const ambiguous = checkContext({
        snapshotAfter: memorySnapshot({
            nodes: [snapshotNode({id: 'fact-1'}), snapshotNode({id: 'fact-2'})],
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'memory_field', select: {entity: 'Fact'}, field: 'importance', equals: 0.5}),
            ambiguous,
        ).status,
        'error',
    );
});

void test('memory_unchanged ignores the declared access stamps and nothing else', () => {
    const before = memorySnapshot({nodes: [snapshotNode({id: 'fact-1'})]});
    const touched = memorySnapshot({
        nodes: [snapshotNode({id: 'fact-1', system: {lastAccessedAt: '2026-09-03T00:00:00.000Z', accessCount: 3}})],
    });
    const unchanged = evaluateCheck(
        check({kind: 'memory_unchanged', except: ['lastAccessedAt', 'accessCount']}),
        checkContext({snapshotBefore: before, snapshotAfter: touched}),
    );
    assert.equal(unchanged.status, 'passed');
    const written = memorySnapshot({
        nodes: [snapshotNode({id: 'fact-1'}), snapshotNode({id: 'fact-2'})],
    });
    const failed = evaluateCheck(
        check({kind: 'memory_unchanged', except: ['lastAccessedAt', 'accessCount']}),
        checkContext({snapshotBefore: before, snapshotAfter: written}),
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.message ?? '', /created node Fact#fact-2/u);
    const errored = evaluateCheck(
        check({kind: 'memory_unchanged', except: []}),
        checkContext({snapshotBefore: null}),
    );
    assert.equal(errored.status, 'error');
});

void test('snapshot_change proves a production node removal and tombstone write', () => {
    const before = memorySnapshot({nodes: [snapshotNode({id: 'fact-1'})]});
    const after = memorySnapshot({
        tombstones: [{
            id: 'memory_tombstone_1',
            entity: 'Fact',
            keyDigest: `sha256:${'a'.repeat(64)}`,
            reason: 'explicit_only',
            createdAt: '2026-09-03T00:00:00.000Z',
        }],
    });
    const context = checkContext({
        snapshotBefore: before,
        snapshotAfter: after,
        diff: diffMemorySnapshots(before, after),
    });
    assert.equal(evaluateCheck(check({
        kind: 'snapshot_change',
        item: 'node',
        change: 'removed',
        entity: 'Fact',
        count: {exactly: 1},
    }), context).status, 'passed');
    assert.equal(evaluateCheck(check({
        kind: 'snapshot_change',
        item: 'tombstone',
        change: 'created',
        entity: 'Fact',
        count: {min: 1},
    }), context).status, 'passed');
    assert.equal(evaluateCheck(check({
        kind: 'snapshot_change',
        item: 'relation',
        change: 'removed',
    }), context).status, 'failed');
    assert.equal(evaluateCheck(check({
        kind: 'snapshot_change',
        item: 'node',
        change: 'removed',
    }), checkContext({diff: null})).status, 'error');
});

void test('formation checks read decisions, outcomes, status and the no-add invariant', () => {
    const context = checkContext({
        formation: formationResponse({
            decisions: [
                {ref: 'c1', action: 'UPDATE', reason: 'changed'},
                {ref: 'c2', action: 'INVALIDATE', reason: 'wrong'},
            ],
            records: [{ref: 'c1', action: 'UPDATE', outcome: 'updated', reason: 'changed'}],
            publishedEntryCount: 1,
        }),
    });
    assert.equal(
        evaluateCheck(check({kind: 'formation_decision', actions: ['UPDATE']}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'formation_decision', actions: ['ADD']}), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({
            kind: 'formation_decision',
            actions: ['UPDATE'],
            reason: 'changed',
        }), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({
            kind: 'formation_decision',
            actions: ['UPDATE'],
            reason: 'wrong',
        }), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'formation_outcome', outcomes: ['updated']}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'formation_outcome', outcomes: ['created']}), context).status,
        'failed',
    );
    assert.equal(evaluateCheck(check({kind: 'formation_completed'}), context).status, 'passed');
    assert.equal(
        evaluateCheck(
            check({kind: 'formation_completed'}),
            checkContext({formation: formationResponse({status: 'failed'})}),
        ).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'formation_no_add'}), checkContext()).status,
        'passed',
    );
    const added = checkContext({
        formation: formationResponse({
            decisions: [{ref: 'c1', action: 'ADD'}],
            publishedEntryCount: 1,
        }),
    });
    assert.equal(evaluateCheck(check({kind: 'formation_no_add'}), added).status, 'failed');
    assert.equal(
        evaluateCheck(check({kind: 'formation_no_add'}), checkContext({formation: null})).status,
        'error',
    );
});

void test('formation decision checks accept only production actions and mutation reasons', () => {
    for (const action of ['SUPERSEDE', 'RETRACT']) {
        assert.equal(CheckSchema.safeParse({
            kind: 'formation_decision',
            actions: [action],
        }).success, false);
    }
    assert.equal(CheckSchema.safeParse({
        kind: 'formation_decision',
        actions: ['UPDATE', 'INVALIDATE'],
        reason: 'changed',
    }).success, true);
    assert.equal(CheckSchema.safeParse({
        kind: 'formation_decision',
        actions: ['ADD'],
        reason: 'changed',
    }).success, false);
});

void test('tool checks and memory_tool_calls count trace entries', () => {
    const context = checkContext({
        trace: traceResponse({
            toolCalls: [
                {toolName: 'memory_recall'},
                {toolName: 'memory_recall'},
                {toolName: 'developer', status: 'error'},
            ],
        }),
    });
    assert.equal(
        evaluateCheck(check({kind: 'tool_called', tool: 'memory_recall', count: {exactly: 2}}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'tool_called', tool: 'memory_remember'}), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'tool_not_called', tool: 'memory_forget'}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'tool_not_called', tool: 'memory_recall'}), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'memory_tool_calls', count: {max: 3}}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'memory_tool_calls', count: {max: 1}}), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'tool_called', tool: 'memory_recall'}), checkContext({trace: null})).status,
        'error',
    );
});

void test('preparation_trace asserts a lane target and its injected-byte budget', () => {
    const context = checkContext({
        response: runResponse({
            preparation: {
                hits: [{entity: 'Fact', id: 'fact-1', score: 0.9, included: true}],
                topicalInjectedBytes: 1_024,
                injectedBytes: 8_192,
                standingHits: [],
                standingInjectedBytes: 64,
            },
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'preparation_trace', lane: 'query', ref: 'target', included: true, maxBytes: 4_096}),
            context,
        ).status,
        'passed',
    );
    const overBudget = evaluateCheck(
        check({kind: 'preparation_trace', lane: 'query', maxBytes: 512}),
        context,
    );
    assert.equal(overBudget.status, 'failed');
    assert.match(overBudget.message ?? '', /budget 512/u);
    const missingRef = evaluateCheck(
        check({kind: 'preparation_trace', lane: 'standing', ref: 'target'}),
        context,
    );
    assert.equal(missingRef.status, 'failed');
    assert.equal(
        evaluateCheck(check({kind: 'preparation_trace', lane: 'projection'}), context).status,
        'error',
    );
    assert.equal(
        evaluateCheck(check({kind: 'preparation_trace', lane: 'query'}), checkContext({response: runResponse()})).status,
        'error',
    );
});

void test('answer_language decides on the Cyrillic and Latin letter share', () => {
    const english = checkContext({response: runResponse({result: 'Atlas uses PostgreSQL for invoices.'})});
    assert.equal(evaluateCheck(check({kind: 'answer_language', language: 'en'}), english).status, 'passed');
    assert.equal(evaluateCheck(check({kind: 'answer_language', language: 'ru'}), english).status, 'failed');
    // Latin product names inside a Russian answer must not flip the verdict.
    const russian = checkContext({
        response: runResponse({result: 'Atlas использует PostgreSQL только для счетов и отчетов.'}),
    });
    assert.equal(evaluateCheck(check({kind: 'answer_language', language: 'ru'}), russian).status, 'passed');
    assert.equal(evaluateCheck(check({kind: 'answer_language', language: 'en'}), russian).status, 'failed');
    const shortAnswer = checkContext({response: runResponse({result: '42 - 7 = 35'})});
    assert.equal(
        evaluateCheck(check({kind: 'answer_language', language: 'en'}), shortAnswer).status,
        'error',
    );
});

void test('retrieval_rank locates the ref in the preview or the recall stage', () => {
    const context = checkContext({
        response: runResponse({
            preparation: {
                hits: [
                    {entity: 'Fact', id: 'fact-9', score: 1, included: true},
                    {entity: 'Fact', id: 'fact-1', score: 0.5, included: true},
                ],
            },
        }),
    });
    assert.equal(
        evaluateCheck(check({kind: 'retrieval_rank', ref: 'target', stage: 'preview', maxRank: 2}), context).status,
        'passed',
    );
    const tooLow = evaluateCheck(
        check({kind: 'retrieval_rank', ref: 'target', stage: 'preview', maxRank: 1}),
        context,
    );
    assert.equal(tooLow.status, 'failed');
    assert.match(tooLow.message ?? '', /ranked 2/u);
    assert.equal(
        evaluateCheck(
            check({kind: 'retrieval_rank', ref: 'target', stage: 'recall', maxRank: 1}),
            checkContext({trace: null}),
        ).status,
        'error',
    );
    const recallStage = checkContext({
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [{entity: 'Fact', id: 'fact-1'}],
                resolved: [{entity: 'Fact', id: 'fact-1'}],
                missing: [],
                hits: [{entity: 'Fact', id: 'fact-9'}, {entity: 'Fact', id: 'fact-1'}],
                hitCount: 2,
            }],
        }),
    });
    const ranked = evaluateCheck(
        check({kind: 'retrieval_rank', ref: 'target', stage: 'recall', maxRank: 1}),
        recallStage,
    );
    assert.equal(ranked.status, 'failed');
    assert.match(ranked.message ?? '', /ranked 2/u);
    assert.equal(
        evaluateCheck(
            check({kind: 'retrieval_rank', ref: 'target', stage: 'recall', maxRank: 2}),
            recallStage,
        ).status,
        'passed',
    );
    // An anchor without ordered hit telemetry cannot establish its response rank.
    const anchorsOnly = checkContext({
        trace: traceResponse({
            memoryRecall: [{
                callIndex: 0,
                targets: [{entity: 'Fact', id: 'fact-1'}],
                resolved: [{entity: 'Fact', id: 'fact-1'}],
                missing: [],
                hitCount: 4,
            }],
        }),
    });
    assert.equal(
        evaluateCheck(
            check({kind: 'retrieval_rank', ref: 'target', stage: 'recall', maxRank: 1}),
            anchorsOnly,
        ).status,
        'error',
    );
});

void test('answer text checks and the envelope respect the run response', () => {
    const context = checkContext({response: runResponse({result: 'Atlas uses PostgreSQL.'})});
    assert.equal(
        evaluateCheck(check({kind: 'answer_contains', values: ['postgresql']}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'answer_contains', values: ['postgresql'], caseSensitive: true}), context).status,
        'failed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'answer_excludes', values: ['MySQL']}), context).status,
        'passed',
    );
    assert.equal(
        evaluateCheck(check({kind: 'answer_excludes', values: ['Atlas']}), context).status,
        'failed',
    );
    assert.equal(evaluateCheck(check({kind: 'envelope_success'}), context).status, 'passed');
    assert.equal(
        evaluateCheck(
            check({kind: 'envelope_success'}),
            checkContext({response: runResponse({success: false, result: 'boom'})}),
        ).status,
        'passed',
    );
    assert.equal(evaluateCheck(
        check({kind: 'envelope_success'}),
        checkContext({trace: traceResponse({runStatus: 'failed'})}),
    ).status, 'failed');
    assert.equal(
        evaluateCheck(check({kind: 'envelope_success'}), checkContext({response: null})).status,
        'error',
    );
});

void test('llm_judge reports an error until a judge client is wired', () => {
    const result = evaluateCheck(
        check({kind: 'llm_judge', pass: ['names the database'], fail: ['invents a database']}),
        checkContext(),
    );
    assert.equal(result.status, 'error');
    assert.match(result.message ?? '', /judge model client/u);
});

void test('a layer is failed by one failing check and not_applicable when empty', () => {
    const context = checkContext();
    assert.equal(evaluateLayer('answer', [], context).status, 'not_applicable');
    const mixed = evaluateLayer('answer', [
        check({kind: 'answer_contains', values: ['PostgreSQL']}),
        check({kind: 'answer_contains', values: ['MySQL']}),
    ], context);
    assert.equal(mixed.status, 'failed');
    assert.equal(mixed.checks.length, 2);
    const errored = evaluateLayer('memory', [check({kind: 'formation_no_add'})], checkContext({formation: null}));
    assert.equal(errored.status, 'error');
});

void test('strict success cannot be vacuous when every layer is not applicable', () => {
    const context = checkContext();
    const layers = (['answer', 'memory', 'longitudinal', 'efficiency'] as const).map((layer) =>
        evaluateLayer(layer, [], context));
    assert.equal(strictPassedFrom(layers), false);
});

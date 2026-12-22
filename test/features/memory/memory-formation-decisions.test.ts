import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {
    MemoryFormationDecisionBatchSchema,
    planMemoryFormationDecisions,
    type MemoryFormationDecision,
    type MemoryFormationExistingEntry,
} from '../../../src/features/memory/formation/memory-formation-decisions';

/**
 * The planner is the first of the two places that enforce the rule automatic
 * formation exists under: it may rewrite or retire only what it wrote itself.
 * The second is `MemoryService.rememberForFormation`, exercised in
 * `memory-formation-publish.test.ts` against a real store.
 */

function claim(ref: string, entity = 'Note'): MemoryCandidate {
    return {ref, entity, data: {title: ref, body: `${ref} body`}, relations: []};
}

function scalarIncrement(ref: string): MemoryCandidate {
    return {
        ref,
        entity: 'Fact',
        data: {statement: 'Three more flaky tests appeared.'},
        relations: [],
        attribute: 'flaky-test-count',
        subject: {kind: 'team'},
        scalar: {operation: 'increment', value: 3, unit: 'count'},
    };
}

const AUTO_ENTRY: MemoryFormationExistingEntry = {
    entity: 'Note',
    id: 'note-auto',
    sourceKind: 'formation_auto',
};

const HUMAN_ENTRY: MemoryFormationExistingEntry = {
    entity: 'Note',
    id: 'note-human',
    sourceKind: 'agent_explicit',
};

function plan(
    decisions: readonly MemoryFormationDecision[],
    claims: readonly MemoryCandidate[] = [claim('a')],
    existing: readonly MemoryFormationExistingEntry[] = [AUTO_ENTRY, HUMAN_ENTRY],
) {
    return planMemoryFormationDecisions({
        claims,
        decisions,
        existing,
    });
}

void test('ADD stores the claim as a new entry', () => {
    const result = plan([{ref: 'a', action: 'ADD'}]);
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.invalidate, []);
    assert.deepEqual(result.records, [{ref: 'a', action: 'ADD', outcome: 'added'}]);
});

void test('ADD slot sources preserve the extracted claim without granting a mutation', () => {
    const candidate: MemoryCandidate = {...claim('a'), attribute: 'project-storage-engine:Atlas',
        subject: {kind: 'team'}, observation: 'current', evidenceRefs: ['source:m1']};
    for (const sourceKind of ['formation_auto', 'agent_explicit']) {
        const source = {entity: 'Note', id: 'existing-setting', sourceKind, claimAttribute: 'storage-engine:Atlas'};
        const result = plan([{ref: 'a', action: 'ADD', slotSource: {entity: source.entity, id: source.id}}],
            [candidate], [source]);
        assert.deepEqual(result.candidates, [candidate]);
        assert.deepEqual(result.slotSources, {a: {entity: source.entity, id: source.id}});
        assert.deepEqual(result.targets, {});
        assert.deepEqual(result.evidenceTargets, {});
        assert.deepEqual(result.invalidate, []);
        assert.deepEqual(result.records, [{ref: 'a', action: 'ADD', outcome: 'added'}]);
    }
    for (const slotSource of [undefined, null]) {
        const result = plan([{ref: 'a', action: 'ADD', slotSource}], [candidate]);
        assert.deepEqual(result.candidates, [candidate]);
        assert.deepEqual(result.slotSources, {});
    }
});

void test('invalid ADD slot sources fail closed even when reconciliation is bypassed', () => {
    const candidate: MemoryCandidate = {...claim('a'), attribute: 'project-storage-engine:Atlas', subject: {kind: 'team'}};
    const source = {...HUMAN_ENTRY, claimAttribute: 'storage-engine:Atlas'};
    for (const [entry, input] of [
        [undefined, candidate],
        [{...source, entity: 'Fact'}, candidate],
        [{...source, claimAttribute: null}, candidate],
        [source, {...candidate, attribute: undefined}],
        [source, {...candidate, subject: undefined}],
        [source, {...candidate, scalar: {operation: 'increment', value: 1, unit: 'count'}}],
    ] satisfies readonly (readonly [MemoryFormationExistingEntry | undefined, MemoryCandidate])[]) {
        assert.throws(() => plan([{ref: 'a', action: 'ADD', slotSource: {entity: source.entity, id: source.id}}],
            [input], entry === undefined ? [] : [entry]), /Invalid formation ADD claim-slot source/u);
    }
    assert.throws(() => plan([{ref: 'a', action: 'ADD', slotSource: source, target: source}],
        [candidate], [source]), /Invalid formation ADD claim-slot source/u);
});

void test('slot source planning retains own prototype-named candidate references', () => {
    const source = {...HUMAN_ENTRY, claimAttribute: 'storage-engine:Atlas'};
    for (const ref of ['__proto__', 'constructor']) {
        const candidate: MemoryCandidate = {...claim(ref), attribute: 'project-storage-engine:Atlas', subject: {kind: 'team'}};
        const result = plan([{ref, action: 'ADD', slotSource: source}], [candidate], [source]);
        assert.deepEqual(Object.entries(result.slotSources), [[ref, {entity: source.entity, id: source.id}]]);
        assert.deepEqual(result.candidates, [candidate]);
    }
});

void test('a dropped dependent claim cannot leave an orphan ADD slot source', () => {
    const candidate: MemoryCandidate = {...claim('a'), attribute: 'storage-engine:Atlas',
        subject: {kind: 'refs', refs: [{candidateRef: 'missing'}]}};
    const source = {...HUMAN_ENTRY, claimAttribute: 'storage-engine:Atlas'};
    const result = plan([{ref: 'a', action: 'ADD', slotSource: source}], [candidate], [source]);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.slotSources, {});
    assert.deepEqual(result.records, [{ref: 'a', action: 'ADD', outcome: 'noop'}]);
});

void test('only ADD accepts the nullable slot source decision field', () => {
    const slotSource = {entity: 'Note', id: 'note-1'};
    for (const value of [undefined, null, slotSource]) {
        assert.deepEqual(MemoryFormationDecisionBatchSchema.parse({decisions: [{ref: 'a', action: 'ADD', slotSource: value}]}),
            {decisions: [{ref: 'a', action: 'ADD', slotSource: value}]});
    }
    for (const action of ['NOOP', 'UPDATE', 'INVALIDATE']) {
        for (const value of [null, slotSource]) {
            assert.throws(() => MemoryFormationDecisionBatchSchema.parse({decisions: [{ref: 'a', action,
                reason: action === 'NOOP' ? null : 'changed', slotSource: value}]}));
        }
    }
});

void test('targeted NOOP rebinds same-batch subjects and relations without rewriting the subject', () => {
    const service = claim('service', 'Service');
    const rule: MemoryCandidate = {...claim('rule', 'OperatingRule'), attribute: 'abac_policy',
        subject: {kind: 'refs', refs: [{candidateRef: 'service'}]}};
    const repository: MemoryCandidate = {...claim('repo', 'ScmRepository'), relations: [{
        relation: 'repositoryForService', direction: 'out', target: {candidateRef: 'service'},
    }]};
    for (const sourceKind of ['formation_auto', 'agent_explicit']) {
        const result = plan([
            {ref: 'service', action: 'NOOP', target: {entity: 'Service', id: 'known-service'}},
            {ref: 'rule', action: 'ADD'}, {ref: 'repo', action: 'ADD'},
        ], [rule, repository, service], [{entity: 'Service', id: 'known-service', sourceKind}]);
        assert.deepEqual(result.candidates.map(({ref}) => ref), ['rule', 'repo']);
        assert.deepEqual(result.candidates[0]?.subject, {kind: 'refs', refs: [{entity: 'Service', id: 'known-service'}]});
        assert.deepEqual(result.candidates[1]?.relations[0]?.target, {entity: 'Service', id: 'known-service'});
        assert.deepEqual(result.targets, {});
    }
});

void test('a missing subject drops dependent claims transitively and never broadens them to the team', () => {
    const service = claim('service', 'Service');
    const rule: MemoryCandidate = {...claim('rule', 'OperatingRule'),
        subject: {kind: 'refs', refs: [{candidateRef: 'service'}]}};
    const dependent: MemoryCandidate = {...claim('dependent', 'Fact'),
        subject: {kind: 'refs', refs: [{candidateRef: 'rule'}]}};
    const result = plan([{ref: 'service', action: 'NOOP'}, {ref: 'rule', action: 'ADD'},
        {ref: 'dependent', action: 'ADD'}], [dependent, rule, service], []);
    assert.deepEqual(result.candidates, []);
    assert.ok(result.records.every(({outcome}) => outcome === 'noop'));
    const updated = plan([{ref: 'service', action: 'UPDATE', reason: 'changed',
        target: {entity: 'Service', id: 'known-service'}}, {ref: 'rule', action: 'ADD'}],
    [rule, service], [{entity: 'Service', id: 'known-service', sourceKind: 'formation_auto'}]);
    assert.deepEqual(updated.candidates[0]?.subject, rule.subject);
    assert.equal(updated.targets.service.id, 'known-service');
});

void test('an increment is published only against one compatible aggregate target', () => {
    const increment = scalarIncrement('delta');
    const target: MemoryFormationExistingEntry = {
        entity: 'Fact',
        id: 'flaky-total',
        sourceKind: 'formation_auto',
        claimAttribute: 'flaky-test-count',
        normalizedScalar: {value: 15, unit: 'count'},
    };
    const updated = plan([{
        ref: 'delta',
        action: 'UPDATE',
        target: {entity: 'Fact', id: 'flaky-total'},
        reason: 'changed',
    }], [increment], [target]);
    assert.deepEqual(updated.candidates, [increment]);
    assert.deepEqual(updated.targets, {
        delta: {entity: 'Fact', id: 'flaky-total', reason: 'changed'},
    });

    const missingBase = plan([{ref: 'delta', action: 'ADD'}], [increment], []);
    assert.deepEqual(missingBase.candidates, []);
    assert.deepEqual(missingBase.records, [{
        ref: 'delta',
        action: 'ADD',
        outcome: 'noop',
    }]);

    const incompatible = plan([{
        ref: 'delta',
        action: 'UPDATE',
        target: {entity: 'Fact', id: 'flaky-total'},
        reason: 'changed',
    }], [increment], [{...target, normalizedScalar: {value: 45, unit: 's'}}]);
    assert.deepEqual(incompatible.candidates, []);
    assert.deepEqual(incompatible.records, [{
        ref: 'delta',
        action: 'UPDATE',
        outcome: 'noop',
        reason: 'changed',
    }]);

    const wrongAttribute = plan([{
        ref: 'delta',
        action: 'UPDATE',
        target: {entity: 'Fact', id: 'flaky-total'},
        reason: 'changed',
    }], [increment], [{...target, claimAttribute: 'retry-count'}]);
    assert.deepEqual(wrongAttribute.candidates, []);
    assert.deepEqual(wrongAttribute.records, [{
        ref: 'delta',
        action: 'UPDATE',
        outcome: 'noop',
        reason: 'changed',
    }]);

    const retractedBase = plan([{
        ref: 'delta',
        action: 'UPDATE',
        target: {entity: 'Fact', id: 'flaky-total'},
        reason: 'wrong',
    }], [increment], [target]);
    assert.deepEqual(retractedBase.candidates, []);
    assert.deepEqual(retractedBase.records, [{
        ref: 'delta',
        action: 'UPDATE',
        outcome: 'noop',
        reason: 'wrong',
    }]);
});

void test('an equivalent normalized aggregate becomes evidence-only instead of a rewrite', () => {
    const equivalent: MemoryCandidate = {
        ref: 'same-timeout',
        entity: 'Fact',
        data: {statement: 'Timeout is 45000 ms.'},
        relations: [],
        attribute: 'timeout',
        subject: {kind: 'team'},
        evidenceRefs: ['source:m2'],
        scalar: {operation: 'aggregate', value: 45, unit: 's'},
    };
    const result = plan([{
        ref: 'same-timeout',
        action: 'UPDATE',
        target: {entity: 'Fact', id: 'timeout-auto'},
        reason: 'changed',
    }], [equivalent], [{
        entity: 'Fact',
        id: 'timeout-auto',
        sourceKind: 'formation_auto',
        claimAttribute: 'timeout',
        normalizedScalar: {value: 45, unit: 's'},
    }]);

    assert.deepEqual(result.candidates, [equivalent]);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.evidenceTargets, {
        'same-timeout': {entity: 'Fact', id: 'timeout-auto'},
    });
    assert.deepEqual(result.records, [{
        ref: 'same-timeout',
        action: 'UPDATE',
        outcome: 'noop',
        reason: 'changed',
    }]);
});

void test('reconciliation cannot patch semantic time owned by extraction or the calendar engine', () => {
    const episode: MemoryCandidate = {
        ref: 'booking',
        entity: 'Episode',
        data: {
            title: 'Booked the San Francisco Airbnb three months before the stay',
            summary: 'The Airbnb was booked three months before the San Francisco stay.',
            occurredAt: '2023-05-27T00:00:00.000Z',
            timePrecision: 'approximate',
            timeDescription: 'three months before the stay',
            participants: [],
            tags: [],
        },
        relations: [],
    };
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{
            ref: 'booking',
            action: 'ADD',
            temporalPatch: {occurredAt: '2022-12-27T00:00:00.000Z'},
        }],
    }), /[Uu]nrecognized key/u);

    const result = plan([{ref: 'booking', action: 'ADD'}], [episode]);
    assert.deepEqual(result.candidates, [episode]);
});

void test('NOOP writes nothing, and a claim nobody decided on is a NOOP', () => {
    assert.deepEqual(plan([{ref: 'a', action: 'NOOP'}]).candidates, []);
    const silent = plan([]);
    assert.deepEqual(silent.candidates, []);
    assert.deepEqual(silent.records, [{ref: 'a', action: 'NOOP', outcome: 'noop'}]);
});

void test('targeted NOOP keeps only the claim needed for an evidence attachment', () => {
    const evidenced = {...claim('a'), evidenceRefs: ['source:m1']};
    const result = plan([{
        ref: 'a',
        action: 'NOOP',
        target: {entity: 'Note', id: 'note-auto'},
    }], [evidenced]);

    assert.deepEqual(result.candidates, [evidenced]);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.evidenceTargets, {
        a: {entity: 'Note', id: 'note-auto'},
    });
    assert.deepEqual(result.records, [{ref: 'a', action: 'NOOP', outcome: 'noop'}]);
});

void test('targeted NOOP cannot attach evidence to foreign or mismatched entries', () => {
    const foreign = plan([{
        ref: 'a',
        action: 'NOOP',
        target: {entity: 'Note', id: 'note-human'},
    }]);
    assert.deepEqual(foreign.candidates, []);
    assert.deepEqual(foreign.evidenceTargets, {});
    assert.deepEqual(foreign.records, [{
        ref: 'a',
        action: 'NOOP',
        outcome: 'blocked_foreign',
    }]);

    const mismatched = plan([{
        ref: 'a',
        action: 'NOOP',
        target: {entity: 'Ticket', id: 'ticket-auto'},
    }], [claim('a')], [{
        entity: 'Ticket',
        id: 'ticket-auto',
        sourceKind: 'formation_auto',
    }]);
    assert.deepEqual(mismatched.candidates, []);
    assert.deepEqual(mismatched.evidenceTargets, {});
    assert.deepEqual(mismatched.records, [{
        ref: 'a',
        action: 'NOOP',
        outcome: 'unknown_target',
    }]);
});

void test('UPDATE of an automatic entry rewrites that exact entry', () => {
    const result = plan([{
        ref: 'a',
        action: 'UPDATE',
        target: {entity: 'Note', id: 'note-auto'},
        reason: 'changed',
        explanation: 'The value changed after the old observation.',
    }]);
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.targets, {a: {
        entity: 'Note',
        id: 'note-auto',
        reason: 'changed',
        explanation: 'The value changed after the old observation.',
    }});
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'updated',
        reason: 'changed',
    }]);
});

void test('a cross-entity UPDATE remains additive even if it bypasses reconciliation', () => {
    const result = planMemoryFormationDecisions({
        claims: [claim('trip', 'Episode')],
        decisions: [{
            ref: 'trip',
            action: 'UPDATE',
            target: {entity: 'Fact', id: 'trip-fact'},
            reason: 'changed',
        }],
        existing: [{entity: 'Fact', id: 'trip-fact', sourceKind: 'formation_auto'}],
    });

    assert.deepEqual(result.candidates.map(({ref}) => ref), ['trip']);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.records, [{
        ref: 'trip',
        action: 'UPDATE',
        outcome: 'added',
        reason: 'changed',
    }]);
});

void test('INVALIDATE of an automatic entry retires it and does not store the claim', () => {
    const result = plan([{
        ref: 'a',
        action: 'INVALIDATE',
        target: {entity: 'Note', id: 'note-auto'},
        reason: 'wrong',
        explanation: 'Исходная запись была ошибочной.',
    }]);
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.invalidate, [{
        entity: 'Note',
        id: 'note-auto',
        reason: 'wrong',
        explanation: 'Исходная запись была ошибочной.',
    }]);
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'INVALIDATE',
        outcome: 'invalidated',
        reason: 'wrong',
    }]);
});

void test('the planner permits only the first mutation of one target', () => {
    const result = plan(
        [{
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-auto'},
            reason: 'changed',
        }, {
            ref: 'b',
            action: 'INVALIDATE',
            target: {entity: 'Note', id: 'note-auto'},
            reason: 'wrong',
        }],
        [claim('a'), claim('b')],
    );

    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.targets, {a: {
        entity: 'Note',
        id: 'note-auto',
        reason: 'changed',
    }});
    assert.deepEqual(result.invalidate, []);
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'updated',
        reason: 'changed',
    }, {
        ref: 'b',
        action: 'INVALIDATE',
        outcome: 'noop',
        reason: 'wrong',
    }]);
});

void test('UPDATE of an entry a person wrote becomes an engine-arbitrated addition', () => {
    const result = plan([{
        ref: 'a',
        action: 'UPDATE',
        target: {entity: 'Note', id: 'note-human'},
        reason: 'changed',
        explanation: 'новая формулировка',
    }]);
    assert.deepEqual(result.targets, {}, 'no in-place rewrite');
    assert.deepEqual(result.invalidate, []);
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'blocked_foreign',
        reason: 'changed',
    }]);
    assert.deepEqual(result.candidates[0]?.relations, []);
});

void test('INVALIDATE of an entry a person wrote never retires it', () => {
    const result = plan([{
        ref: 'a',
        action: 'INVALIDATE',
        target: {entity: 'Note', id: 'note-human'},
        reason: 'wrong',
    }]);
    assert.deepEqual(result.invalidate, [], 'human knowledge is never retired by formation');
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(
        result.records,
        [{
            ref: 'a',
            action: 'INVALIDATE',
            outcome: 'blocked_foreign',
            reason: 'wrong',
        }],
    );
});

void test('an entry with no recorded source counts as foreign', () => {
    const result = planMemoryFormationDecisions({
        claims: [claim('a')],
        decisions: [{
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'legacy'},
            reason: 'changed',
        }],
        existing: [{entity: 'Note', id: 'legacy', sourceKind: null}],
    });
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'blocked_foreign',
        reason: 'changed',
    }]);
});

void test('the planner never injects engine-owned contradiction relations', () => {
    const result = planMemoryFormationDecisions({
        claims: [claim('a')],
        decisions: [{
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-human'},
            reason: 'wrong',
        }],
        existing: [HUMAN_ENTRY],
    });
    assert.deepEqual(result.candidates[0]?.relations, []);
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'blocked_foreign',
        reason: 'wrong',
    }]);
});

void test('a decision aimed at an entry the planner cannot see degrades to an addition', () => {
    const result = plan([{
        ref: 'a',
        action: 'UPDATE',
        target: {entity: 'Note', id: 'unseen'},
        reason: 'changed',
    }]);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'unknown_target',
        reason: 'changed',
    }]);
});

void test('an UPDATE with no target at all is an addition, not a silent overwrite', () => {
    const result = plan([{ref: 'a', action: 'UPDATE', reason: 'changed'}]);
    assert.deepEqual(result.targets, {});
    assert.deepEqual(result.records, [{
        ref: 'a',
        action: 'UPDATE',
        outcome: 'unknown_target',
        reason: 'changed',
    }]);
});

void test('a decision naming a claim that does not exist is discarded', () => {
    const result = plan([{ref: 'ghost', action: 'ADD'}, {ref: 'a', action: 'ADD'}]);
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.records, [
        {ref: 'ghost', action: 'ADD', outcome: 'unknown_claim'},
        {ref: 'a', action: 'ADD', outcome: 'added'},
    ]);
});

void test('the first decision for a claim wins, so a second one cannot reopen it', () => {
    const result = plan([
        {ref: 'a', action: 'NOOP'},
        {
            ref: 'a',
            action: 'INVALIDATE',
            target: {entity: 'Note', id: 'note-auto'},
            reason: 'wrong',
        },
    ]);
    assert.deepEqual(result.invalidate, []);
    assert.deepEqual(result.candidates, []);
});

void test('a relation pointing at a claim the plan dropped is repaired away', () => {
    const claims: readonly MemoryCandidate[] = [
        {
            ref: 'a',
            entity: 'Note',
            data: {title: 'a', body: 'a'},
            relations: [{relation: 'relatesTo', direction: 'out', target: {candidateRef: 'b'}}],
        },
        claim('b'),
    ];
    const result = plan(
        [{ref: 'a', action: 'ADD'}, {ref: 'b', action: 'NOOP'}],
        claims,
    );
    assert.deepEqual(result.candidates.map(({ref}) => ref), ['a']);
    assert.deepEqual(result.candidates[0]?.relations, []);
});

void test('the decision contract rejects an unknown action and an unknown key', () => {
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{ref: 'a', action: 'DELETE'}],
    }));
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{ref: 'a', action: 'ADD', overwrite: true}],
    }));
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{ref: 'a', action: 'UPDATE', target: {entity: 'Note', id: 'note-1'}}],
    }));
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{
            ref: 'a',
            action: 'INVALIDATE',
            target: {entity: 'Note', id: 'note-1'},
            reason: 'obsolete',
        }],
    }));
    assert.deepEqual(
        MemoryFormationDecisionBatchSchema.parse({decisions: [{
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-1'},
            reason: 'changed',
            explanation: 'The service moved.',
        }]}),
        {decisions: [{
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-1'},
            reason: 'changed',
            explanation: 'The service moved.',
        }]},
    );
    assert.deepEqual(
        MemoryFormationDecisionBatchSchema.parse({decisions: [{ref: 'a', action: 'ADD'}]}),
        {decisions: [{ref: 'a', action: 'ADD'}]},
    );
    assert.throws(() => MemoryFormationDecisionBatchSchema.parse({
        decisions: [{
            ref: 'a',
            action: 'ADD',
            temporalPatch: {occurredAt: 'five months ago'},
        }],
    }));
});

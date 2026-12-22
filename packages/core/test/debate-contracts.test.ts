import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    DebateInputSchema,
    DebateOutputSchema,
    DebatePositionSchema,
} from '../src/contracts/debate';

void test('debate input accepts a question alone and normalizes optional context', () => {
    assert.deepEqual(DebateInputSchema.parse({question: 'Which approach should we choose?'}), {
        question: 'Which approach should we choose?',
        context: null,
        options: [],
        criteria: [],
        constraints: [],
    });
});

void test('debate input accepts bounded decision context and rejects unknown fields', () => {
    const input = {
        question: 'Which database should serve the new workload?',
        context: 'The service runs in three replicas.',
        options: ['PostgreSQL', 'SQLite'],
        criteria: ['Concurrent writes', 'Operational cost'],
        constraints: ['No single-writer bottleneck'],
    };
    assert.deepEqual(DebateInputSchema.parse(input), input);
    assert.equal(DebateInputSchema.safeParse({...input, hiddenInstruction: true}).success, false);
});

void test('debate model contracts require complete closed objects', () => {
    const position = {
        title: 'Use PostgreSQL',
        proposal: 'Run a managed PostgreSQL cluster.',
        rationale: 'It supports concurrent writers across replicas.',
        advantages: ['Concurrent transactions'],
        tradeoffs: ['Higher operating cost'],
        assumptions: [],
        risks: ['Migration complexity'],
        rejectedAlternatives: ['SQLite requires a single write owner'],
    };
    assert.equal(DebatePositionSchema.safeParse(position).success, true);
    assert.equal(DebatePositionSchema.safeParse({...position, risks: undefined}).success, false);

});

void test('debate verdict keeps decision and uncertainty states consistent', () => {
    const common = {
        confidence: 'medium' as const,
        rationale: 'The concurrency requirement distinguishes the options.',
        assumptions: [],
        risks: [],
        openQuestions: [],
        missingInformation: [],
        nextSteps: [],
    };
    assert.equal(DebateOutputSchema.safeParse({
        ...common,
        verdict: 'selected',
        decision: 'Use PostgreSQL.',
    }).success, true);
    assert.equal(DebateOutputSchema.safeParse({
        ...common,
        verdict: 'selected',
        decision: null,
    }).success, false);
    assert.equal(DebateOutputSchema.safeParse({
        ...common,
        verdict: 'undetermined',
        decision: null,
        missingInformation: ['Expected write concurrency'],
    }).success, true);
    assert.equal(DebateOutputSchema.safeParse({
        ...common,
        verdict: 'undetermined',
        decision: 'Use PostgreSQL.',
    }).success, false);
    assert.equal(DebateOutputSchema.safeParse({
        ...common,
        verdict: 'undetermined',
        decision: null,
    }).success, false);
});

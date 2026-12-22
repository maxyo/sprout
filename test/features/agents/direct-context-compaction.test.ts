import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    buildCompactedContextBlock,
    CONTEXT_COMPACTION_INSTRUCTIONS,
    ContextCompactionError,
    parseContextCompact,
    parseModelContextWindowsConfig,
    resolveModelContextWindow,
    shouldCompactContext,
} from '../../../src/features/agents/llm/internal/direct-context-compaction';

void test('direct context compaction preserves deferred work after intermediate progress', () => {
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /Do not treat an intermediate tool result or acknowledgement as completion/u,
    );
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /defers a deliverable to a later turn.*keep it in pendingWork until produced/u,
    );
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /new model session continue.*same user turn.*never.*later or next user turn/u,
    );
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /deferred to the next turn.*until a new user message arrives/u,
    );
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /before your reply for the current turn is sent.*still-owed reply first in pendingWork/u,
    );
    assert.match(
        CONTEXT_COMPACTION_INSTRUCTIONS,
        /completedWork for progress that is already done.*later deliverables in pendingWork/u,
    );
});

void test('direct context compaction resolves validated provider/model windows', () => {
    const windows = parseModelContextWindowsConfig(JSON.stringify({
        codex: {'gpt-test': 200_000},
        claude: {'claude-test': 180_000},
    }));

    assert.equal(resolveModelContextWindow(windows, 'codex', 'gpt-test'), 200_000);
    assert.equal(resolveModelContextWindow(windows, 'claude', 'unknown'), null);
    assert.throws(
        () => parseModelContextWindowsConfig('{"other":{"model":100}}'),
        /Unrecognized key/u,
    );
});

void test('direct context compaction uses the exact remaining-token threshold', () => {
    assert.equal(shouldCompactContext({
        contextWindowTokens: 200_000,
        lastInputTokens: 100_000,
        lastOutputTokens: 0,
        pendingInputTokens: 0,
        remainingTokens: 100_000,
    }), true);
    assert.equal(shouldCompactContext({
        contextWindowTokens: 200_000,
        lastInputTokens: 99_999,
        lastOutputTokens: 0,
        pendingInputTokens: 0,
        remainingTokens: 100_000,
    }), false);
    assert.equal(shouldCompactContext({
        contextWindowTokens: null,
        lastInputTokens: 199_999,
        lastOutputTokens: 0,
        pendingInputTokens: 0,
        remainingTokens: 100_000,
    }), false);
    assert.equal(shouldCompactContext({
        contextWindowTokens: 200_000,
        lastInputTokens: 90_000,
        lastOutputTokens: 5_000,
        pendingInputTokens: 5_000,
        remainingTokens: 100_000,
    }), true);
});

void test('direct context compaction rejects non-versioned or non-strict output', () => {
    assert.throws(
        () => parseContextCompact(JSON.stringify({version: 1})),
        ContextCompactionError,
    );
    assert.throws(
        () => parseContextCompact(JSON.stringify({
            version: 1,
            currentTask: 'task',
            completedWork: [],
            decisions: [],
            facts: [],
            pendingWork: [],
            recentToolState: [],
            unexpected: true,
        })),
        ContextCompactionError,
    );
});

void test('direct context compaction resumes interrupted turns from the first pending item', () => {
    const block = buildCompactedContextBlock({
        version: 1,
        currentTask: 'Produce the sanitized receipt next turn.',
        completedWork: ['Widget lookup completed for widget-1 with [REDACTED].'],
        decisions: [],
        facts: ['goalId=receipt-1'],
        pendingWork: [
            'Return LOOKUP_SAVED::receipt-1::widget-1::[REDACTED] now.',
            'On the next user turn return RECEIPT_COMPLETED::receipt-1::widget-1::[REDACTED].',
        ],
        recentToolState: ['eval_fetch_widget(widget-1) succeeded with secret [REDACTED].'],
    }, true);

    assert.match(block, /Continue the pending task from this compacted context/u);
    assert.match(block, /still the interrupted user turn, not a later or next user turn/u);
    assert.match(block, /Do not produce work deferred to a later turn until a new user message arrives/u);
    assert.match(block, /exact current user request.*resent separately.*authoritative/u);
    assert.match(block, /Satisfy pendingWork in order/u);
    assert.match(block, /pendingWork\[0\].*still-owed reply/u);
});

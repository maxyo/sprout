import assert from 'node:assert/strict';
import test from 'node:test';
import {
    adfJsonSize,
    buildSproutExpandNode,
    isSproutExpand,
    renderBlocks,
    SPROUT_PLAN_LOCAL_ID,
    SPROUT_PLAN_MARKER,
    SPROUT_PLAN_TITLE,
    spliceSproutExpand,
    sproutExpandIdentity,
    stripSproutExpands,
    type AdfBlock,
} from '../src/domain/jira-adf-document';
import {extractAdfText} from '../src/domain/jira-value.utils';

type JsonRecord = Record<string, unknown>;

function nodes(value: unknown): JsonRecord[] {
    const content = (value as JsonRecord).content;
    assert.ok(Array.isArray(content));
    return content as JsonRecord[];
}

function document(content: unknown[]): JsonRecord {
    return {type: 'doc', version: 1, content};
}

function foreignParagraph(text: string): JsonRecord {
    return {type: 'paragraph', content: [{type: 'text', text}]};
}

function walk(node: unknown, visit: (record: JsonRecord) => void): void {
    if (Array.isArray(node)) {
        for (const item of node as unknown[]) walk(item, visit);
        return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as JsonRecord;
    visit(record);
    walk(record.content, visit);
    walk(record.marks, visit);
}

void test('renderBlocks never emits an empty text node or an empty list', () => {
    const blocks: AdfBlock[] = [
        {kind: 'heading', level: 2, text: 'Approach'},
        {kind: 'paragraph', runs: [{text: ''}, {text: 'Wrap it.', strong: true}, {text: '   '}]},
        {kind: 'bulletList', items: [[{text: ''}], [{text: 'Only real item'}]]},
        {kind: 'orderedList', items: [[{text: ''}]]},
    ];

    const rendered = renderBlocks(blocks);

    // The empty ordered list renders to nothing rather than an invalid node.
    assert.deepEqual(rendered.map((node) => node.type), ['heading', 'paragraph', 'bulletList']);
    walk(rendered, (record) => {
        if (record.type === 'text') assert.notEqual(record.text, '');
        if (record.type === 'bulletList' || record.type === 'orderedList') {
            assert.ok(nodes(record).length > 0);
        }
        if (record.type === 'listItem') assert.ok(nodes(record).length > 0);
    });
    assert.deepEqual(nodes(rendered[1]), [{type: 'text', text: 'Wrap it.', marks: [{type: 'strong'}]}]);
});

void test('renderBlocks clamps the heading level into the ADF range', () => {
    const rendered = renderBlocks([
        {kind: 'heading', level: 0, text: 'Too small'},
        {kind: 'heading', level: 9, text: 'Too large'},
    ]);

    assert.deepEqual(rendered.map((node) => node.attrs), [{level: 1}, {level: 6}]);
});

void test('renderBlocks drops a paragraph-only heading with no text', () => {
    assert.deepEqual(renderBlocks([{kind: 'heading', level: 2, text: '   '}]), []);
});

void test('buildSproutExpandNode carries both identities and non-empty content', () => {
    const node = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Body'}]}]);

    assert.equal(node.type, 'expand');
    assert.deepEqual(node.attrs, {title: SPROUT_PLAN_TITLE, localId: SPROUT_PLAN_LOCAL_ID});
    assert.ok(nodes(node).length > 0);
    // The marker has to survive ADF flattening as one whole text node.
    assert.ok(extractAdfText(node).includes(SPROUT_PLAN_MARKER));
    assert.ok(isSproutExpand(node));
});

void test('an expand is recognised by its marker alone once localId is gone', () => {
    const node = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Body'}]}]);
    const withoutLocalId = {...node, attrs: {title: SPROUT_PLAN_TITLE}};

    assert.ok(isSproutExpand(withoutLocalId));
});

void test('an expand is recognised by localId alone once the marker is gone', () => {
    assert.ok(isSproutExpand({
        type: 'expand',
        attrs: {title: 'Renamed by a human', localId: SPROUT_PLAN_LOCAL_ID},
        content: [foreignParagraph('Someone deleted the marker line.')],
    }));
});

void test('a foreign expand is not mistaken for the Sprout block', () => {
    assert.equal(isSproutExpand({
        type: 'expand',
        attrs: {title: 'Notes'},
        content: [foreignParagraph('Unrelated.')],
    }), false);
    assert.equal(isSproutExpand(foreignParagraph(SPROUT_PLAN_MARKER)), false);
});

void test('stripSproutExpands is total over every shape Jira may return', () => {
    for (const description of [null, undefined, 'plain string description', {type: 'paragraph'}, 42]) {
        const stripped = stripSproutExpands(description);
        assert.equal(stripped.removed, 0);
        assert.deepEqual(stripped.doc, {type: 'doc', version: 1, content: []});
    }
});

void test('stripSproutExpands removes every block and keeps foreign nodes verbatim', () => {
    const human = foreignParagraph('The publisher gives up after one failure.');
    const block = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Plan'}]}]);
    const stripped = stripSproutExpands(document([human, block, {...block}, foreignParagraph('Tail')]));

    assert.equal(stripped.removed, 2);
    assert.deepEqual(nodes(stripped.doc), [human, foreignParagraph('Tail')]);
});

void test('spliceSproutExpand appends at the end and preserves the human text', () => {
    const human = foreignParagraph('The publisher gives up after one failure.');
    const block = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Plan'}]}]);

    const result = spliceSproutExpand(document([human]), block);

    assert.ok(result.ok);
    assert.equal(result.existing, null);
    assert.deepEqual(nodes(result.doc), [human, block]);
});

void test('spliceSproutExpand replaces an existing block in place', () => {
    const head = foreignParagraph('Head');
    const tail = foreignParagraph('Tail');
    const previous = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Old plan'}]}]);
    const next = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'New plan'}]}]);

    const result = spliceSproutExpand(document([head, previous, tail]), next);

    assert.ok(result.ok);
    assert.deepEqual(result.existing, previous);
    assert.deepEqual(nodes(result.doc), [head, next, tail]);
});

void test('spliceSproutExpand builds a document when the description is empty', () => {
    const block = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Plan'}]}]);

    const result = spliceSproutExpand(null, block);

    assert.ok(result.ok);
    assert.deepEqual(result.doc, {type: 'doc', version: 1, content: [block]});
});

void test('spliceSproutExpand refuses two blocks rather than orphaning one', () => {
    const block = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Plan'}]}]);

    const result = spliceSproutExpand(document([block, {...block}]), block);

    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, 'multiple_blocks');
    assert.equal(result.ok === false && result.matches, 2);
});

void test('sproutExpandIdentity ignores a localId Jira may have rewritten', () => {
    const node = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Plan'}]}]);
    const rewritten = {...node, attrs: {title: SPROUT_PLAN_TITLE, localId: 'jira-generated-id'}};

    assert.equal(sproutExpandIdentity(node), sproutExpandIdentity(rewritten));
    assert.notEqual(
        sproutExpandIdentity(node),
        sproutExpandIdentity(buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'Other'}]}])),
    );
});

void test('adfJsonSize measures serialized JSON, not visible text', () => {
    const node = buildSproutExpandNode([{kind: 'paragraph', runs: [{text: 'abc'}]}]);

    assert.ok(adfJsonSize(node) > extractAdfText(node).length);
});

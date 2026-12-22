import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
    memoryCuratorExtractionPrompt,
} from '../../../src/features/memory/formation/memory-formation-prompts';
import {
    buildBoundedMemoryFormationSourceMaterial,
} from '../../../src/features/memory/formation/memory-formation-material';

void test('formation instructions preserve unresolved one-off episodes without claim fields', () => {
    assert.match(
        MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
        /unresolved one-off occurrence uses timeDescription without occurredAt or timePrecision/u,
    );
    const material = buildBoundedMemoryFormationSourceMaterial([{
        role: 'user',
        content: 'I completed the milestone last month.',
        evidenceRefs: ['source:m1'],
    }]);
    assert.ok(material);
    const prompt = memoryCuratorExtractionPrompt(
        1,
        material,
        undefined,
        'turn',
        'Episode catalog',
    );

    assert.match(prompt, /Only catalog claim=true entities use attribute and subject/u);
    assert.match(prompt, /represent Episode actors through data\.participants and supported relations/u);
    assert.match(prompt, /A claim about a person keeps its supported person token/u);
    assert.match(prompt, /neither becomes team-wide because the conversation is shared/u);
});

void test('assistant recommendations preserve the described subject without undeclared fields', () => {
    const material = buildBoundedMemoryFormationSourceMaterial([{
        role: 'user',
        content: 'I completed a Data Science certificate last month. Which MBA programs should I research?',
        evidenceRefs: ['source:m1'],
    }, {
        role: 'assistant',
        content: 'Research the University of Florida and Arizona State University programs.',
        evidenceRefs: ['source:m2'],
    }]);
    assert.ok(material);

    const prompt = memoryCuratorExtractionPrompt(
        2,
        material,
        undefined,
        'turn',
        'Note — payload fields: title, body, category, tags',
    );

    assert.match(
        MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
        /Its subject is the named person or object the content describes/u,
    );
    assert.match(
        MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
        /only when the selected entity payload catalog declares observedAt/u,
    );
    assert.match(
        MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT,
        /Never add observedAt or any other field to dataJson unless that field is declared/u,
    );
    assert.match(MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT, /subject\.kind="team" only for genuinely team-wide content/u);
    assert.match(prompt, /completed a Data Science certificate last month/u);
    assert.match(prompt, /University of Florida and Arizona State University/u);
});

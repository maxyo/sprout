import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    evaluateMemoryFormationAdmission,
    isTrivialAcknowledgement,
    normalizeTurnText,
} from '../../../src/features/memory/formation/memory-formation-admission';

/**
 * `memory.formation.mode: auto` has no approval step, so this filter is the
 * only thing that decides which turns cost a model call at all. It rejects
 * content-free turns, never turns because they are short or numerous.
 */
function admit(input: Partial<Parameters<typeof evaluateMemoryFormationAdmission>[0]>) {
    return evaluateMemoryFormationAdmission({
        userText: 'Запомни: релизы по вторникам, а деплой делает Марина из платформенной команды.',
        outputText: 'Записал.',
        ...input,
    });
}

void test('a substantial turn is admitted', () => {
    assert.deepEqual(admit({}), {admitted: true});
});

void test('an empty turn is rejected before anything else', () => {
    assert.deepEqual(
        admit({userText: '   ', outputText: ''}),
        {admitted: false, reason: 'empty_turn'},
    );
});

void test('a trivial acknowledgement is rejected however it is decorated', () => {
    for (const prompt of ['ок', 'ОК!!!', 'спасибо 👍', 'Thanks!', 'ага, спасибо', 'угу']) {
        assert.deepEqual(
            admit({userText: prompt, outputText: ''}),
            {admitted: false, reason: 'trivial_acknowledgement'},
            prompt,
        );
    }
});

void test('an acknowledgement that carries a fact is not an acknowledgement', () => {
    assert.deepEqual(
        admit({userText: 'спасибо, и запомни что я работаю в UTC+3 и не отвечаю после 19:00'}),
        {admitted: true},
    );
});

void test('a substantive assistant-only imported turn is admitted', () => {
    assert.deepEqual(
        admit({
            userText: '',
            outputText: 'The Atlas database is hosted in eu-west-1 and rotates weekly.',
        }),
        {admitted: true},
    );
});

void test('a trivial user message does not hide a substantive assistant response', () => {
    assert.deepEqual(
        admit({
            userText: 'ok',
            outputText: 'The Atlas database moved to eu-west-1 and now rotates weekly.',
        }),
        {admitted: true},
    );
});

void test('a turn is skipped when both authored sides are trivial', () => {
    assert.deepEqual(
        admit({userText: 'ok', outputText: 'thanks'}),
        {admitted: false, reason: 'trivial_acknowledgement'},
    );
});

void test('a trivial assistant-only imported turn is rejected', () => {
    assert.deepEqual(
        admit({userText: '', outputText: 'Thanks!'}),
        {admitted: false, reason: 'trivial_acknowledgement'},
    );
});

void test('a short durable user turn is admitted because there is no length floor', () => {
    assert.deepEqual(
        admit({userText: 'мой ник — mx', outputText: ''}),
        {admitted: true},
    );
});

void test('admission stays lossless under a sustained stream of eligible turns', () => {
    for (let index = 0; index < 1_000; index += 1) {
        assert.deepEqual(
            admit({userText: `durable fact ${index}`, outputText: ''}),
            {admitted: true},
        );
    }
});

void test('normalization folds case, punctuation and compatibility forms', () => {
    assert.equal(normalizeTurnText('  ОК!!!  '), 'ок');
    assert.equal(normalizeTurnText('Thanks, a lot.'), 'thanks a lot');
    assert.equal(normalizeTurnText('ＯＫ'), 'ok');
    assert.equal(normalizeTurnText('👍'), '');
});

void test('the acknowledgement table is matched whole, never as a substring', () => {
    assert.equal(isTrivialAcknowledgement('ок'), true);
    assert.equal(isTrivialAcknowledgement('да, я работаю в Берлине с марта'), false);
});

void test('context-dependent answers are admitted instead of being discarded lexically', () => {
    for (const text of ['да', 'нет', 'верно', 'давай', 'готово', 'yes', 'no', 'done', 'sure']) {
        assert.deepEqual(
            admit({userText: text, outputText: ''}),
            {admitted: true},
            text,
        );
    }
});

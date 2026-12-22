import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {load as loadYaml} from 'js-yaml';
import {z} from 'zod';
import {evaluateWorkflowExpression, type WorkflowExpressionScope} from '../../../src/features/workflows/engine/expression';

import {resolveWorkflowValue} from '../../../src/features/workflows/engine/data-transfer';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const CodeStepSchema = z.object({code: z.string(), with: z.record(z.string(), z.string())});

function evaluateCodeStep(step: z.infer<typeof CodeStepSchema>, scope: WorkflowExpressionScope): unknown {
    return executeWorkflowScript(step.code, {inputs: resolveWorkflowValue(step.with, scope)}, 'code');
}

void test('Jira intake presents distinct blocking questions as separate form fields', () => {
    const workflow = z.object({steps: z.object({
        'clarification-questions': z.object({value: z.string()}),
        clarification: z.object({questionSet: z.object({questions: z.string()})}),
        'intake-answered': z.object({with: z.object({humanQuestions: z.string()})}),
    })}).parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const expression = workflow.steps['clarification-questions'].value;
    assert.equal(typeof expression, 'string');
    if (typeof expression !== 'string') return;
    const prompts = ['Какой репозиторий?', 'Какой допустимый размер фотографии?'];
    const scope = {inputs: {repository: null}, context: {}, steps: {intake: {output: {
        primaryRepository: null,
        missingInformation: [...prompts, prompts[0]].map(question => ({question, blocking: true})).concat([{question: 'Необязательный вопрос', blocking: false}]),
    }}}};
    const result = evaluateWorkflowExpression(expression, scope);
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 2);
    assert.deepEqual(result.map(question => typeof question === 'object' && question !== null && !Array.isArray(question) ? question.prompt : null), prompts);
    assert.doesNotMatch(JSON.stringify(result), /JSON|Which repository|workflow answer/u);
    const answeredScope = {...scope, steps: {...scope.steps, 'clarification-questions': {output: result}}};
    assert.deepEqual(evaluateWorkflowExpression(workflow.steps.clarification.questionSet.questions, answeredScope), result);
    assert.deepEqual(evaluateWorkflowExpression(workflow.steps['intake-answered'].with.humanQuestions, answeredScope), result);
    const fallback = evaluateWorkflowExpression(expression, {inputs: {repository: null}, context: {}, steps: {intake: {output: {primaryRepository: null, missingInformation: []}}}});
    assert.ok(Array.isArray(fallback));
    assert.equal(fallback.length, 1);
    assert.match(JSON.stringify(fallback), /GitLab/u);
});

void test('Jira requirement evidence reads submitted form values without stringifying the answer map', () => {
    const workflow = z.object({steps: z.object({task: z.object({assert: z.array(z.object({items: z.array(z.string())}))})})})
        .parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const expression = workflow.steps.task.assert[0]?.items[0];
    assert.ok(expression);
    for (const fromRound of [false, true]) {
        for (const [quote, expected] of [['Не более 2 МБ', true], ['quality', false], ['Выдуманный критерий', false]] as const) {
            assert.equal(evaluateWorkflowExpression(expression, {inputs: {clarificationNotes: ""}, context: {}, steps: {
                'intake-final': {output: {statements: [{sourceQuote: quote}]}},
                observe: {output: {task: {title: 'Задача', description: 'Фото'}}},
                'clarification-questions': {output: [{id: 'quality', prompt: 'Размер?', required: true}]},
                'clarification-answers': {output: fromRound ? [] : [{response: {quality: 'Не более 2 МБ'}}]},
                'clarification-rounds': {output: fromRound ? {accumulator: {questions: [{id: 'quality'}], answers: [{response: {quality: 'Не более 2 МБ'}}]}} : null},
            }}), expected);
        }
    }
});

void test('SCM planning carries separate form questions and answers into the next draft', () => {
    const workflow = z.object({steps: z.object({
        'clarification-questions': z.object({value: z.string()}),
        'draft-full': z.object({with: z.object({notes: z.string()})}),
        'clarification-notes': CodeStepSchema,
    })}).parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/scm/workflows/plan/attempt/workflow.yaml'), 'utf8')));
    const inputs = {request: {notes: 'Исходные заметки'}, previousDraft: {questions: [
        {id: 'size', text: 'Размер?', context: '', blocking: true},
        {id: 'format', text: 'Формат?', context: 'Для загрузки', blocking: true},
    ]}};
    const questions = evaluateWorkflowExpression(workflow.steps['clarification-questions'].value, {inputs, context: {}, steps: {}});
    assert.ok(Array.isArray(questions));
    assert.equal(questions.length, 2);
    const notes = evaluateCodeStep(workflow.steps['clarification-notes'], {inputs, context: {}, steps: {
        'clarification-questions': {output: questions},
        clarification: {output: {answers: [{response: Object.fromEntries(z.array(z.object({id: z.string()})).parse(questions).map((question, index) => [question.id, index === 0 ? '2 МБ' : 'JPEG']))}]}},
    }});
    assert.equal(evaluateWorkflowExpression(workflow.steps['draft-full'].with.notes, {steps: {'clarification-notes': {output: notes}}}), notes);
    assert.equal(typeof notes, 'string');
    assert.match(String(notes), /Размер\?\n2 МБ/u);
    assert.match(String(notes), /Формат\?\nДля загрузки\nJPEG/u);
});

void test('explicit Jira requirements become checkable criteria without inventing acceptance conditions', () => {
    const workflow = z.object({steps: z.object({
        task: CodeStepSchema,
        plannable: z.object({value: z.string()}),
    })}).parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const requirement = 'Добавить спиннер во время загрузки фотографий.';
    for (const [kind, expected] of [['requirement', true], ['acceptance_criterion', true], ['constraint', false]] as const) {
        const scope = {inputs: {issueKey: 'ACME-5897', repository: 'android/app', requireAcceptanceCriteria: true, clarificationNotes: ''}, context: {}, steps: {
            observe: {output: {task: {description: 'Добавить спиннер'}}},
            'clarification-rounds': {output: null},
            'source-stable': {output: true},
            'intake-final': {output: {statements: [{kind, text: requirement}], missingInformation: []}},
        }};
        const task = z.object({acceptanceCriteria: z.array(z.object({description: z.string()}))}).passthrough()
            .parse(evaluateCodeStep(workflow.steps.task, scope));
        assert.deepEqual(task.acceptanceCriteria.map(criterion => criterion.description), expected ? [requirement] : []);
        assert.equal(evaluateWorkflowExpression(workflow.steps.plannable.value, {...scope, steps: {...scope.steps, task: {output: task}}}), expected);
    }
});

void test('Jira clarification repeats for unresolved answers and retains earlier question context', () => {
    const workflow = z.object({steps: z.object({'clarification-rounds': z.object({repeat: z.object({until: z.string(), maxIterations: z.number()})})})})
        .parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const repeat = workflow.steps['clarification-rounds'].repeat;
    assert.equal(repeat.maxIterations, 10);
    const inputs = {repository: null, requireAcceptanceCriteria: true};
    const intake = {primaryRepository: {repository: 'android/app'}, missingInformation: [], statements: [{kind: 'requirement'}]};
    for (const [current, expected] of [[intake, true], [{...intake, primaryRepository: null}, false], [{...intake, missingInformation: [{blocking: true}]}, false], [{...intake, statements: []}, false]] as const) {
        assert.equal(evaluateWorkflowExpression(repeat.until, {inputs, context: {}, steps: {}, accumulator: {intake: current}}), expected);
    }
    const round = z.object({steps: z.object({context: CodeStepSchema})})
        .parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/clarification/workflow.yaml'), 'utf8')));
    const before = {id: 'repository', prompt: 'Репозиторий?', required: true};
    const after = {id: 'quality', prompt: 'Качество?', required: true};
    const earlier = {response: {repository: 'android/app'}};
    const latest = {response: {quality: 'Сохранить читаемость'}};
    const scope = {inputs: {state: {questions: [before], answers: [earlier]}}, context: {}, steps: {questions: {output: [after]}, clarification: {output: {answers: [latest]}}}};
    assert.deepEqual(evaluateCodeStep(round.steps.context, scope), {questions: [before, after], answers: [earlier, latest]});
    assert.deepEqual(evaluateCodeStep(round.steps.context, {...scope, steps: {...scope.steps, clarification: {output: {answers: [{response: 'not a form'}]}}}}), {questions: [before, after], answers: [earlier, {response: {quality: ''}}]});
});

void test('human deferrals survive normalization even when intake puts them only in notes', () => {
    const workflow = z.object({steps: z.object({
        task: CodeStepSchema,
    })}).parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const answer = 'Без критерия. Делаем конфигурируемое сжатие, значение подбираем позже.';
    const steps = {
        'clarification-questions': {output: [{id: 'quality', prompt: 'Какой измеримый критерий качества?'}]},
        clarification: {output: {answers: [{response: {quality: answer}}]}},
        'clarification-rounds': {output: {accumulator: {
            questions: [{id: 'quality', prompt: 'Какой измеримый критерий качества?'}],
            answers: [{response: {quality: answer}}],
        }}},
        'intake-final': {output: {statements: [], missingInformation: []}},
        observe: {output: {task: {description: 'Сжатие фотографий'}}},
    };
    const inputs = {issueKey: 'ACME-5897', clarificationNotes: ''};
    const normalized = z.object({constraints: z.array(z.object({text: z.string()}))})
        .parse(evaluateCodeStep(workflow.steps.task, {inputs, steps}));
    assert.equal(normalized.constraints.length, 1);
    assert.ok(normalized.constraints[0]?.text.includes(answer));
});

void test('a retry keeps supplied clarification without creating another form response', () => {
    const workflow = z.object({steps: z.object({task: CodeStepSchema})})
        .parse(loadYaml(readFileSync(path.resolve(__dirname, '../../../packages/jira/workflows/jira-plan-task/workflow.yaml'), 'utf8')));
    const text = 'Без критерия. Сжатие конфигурируемое, значение подберём позже.';
    const result = z.object({constraints: z.array(z.object({text: z.string()}))}).parse(evaluateCodeStep(
        workflow.steps.task,
        {inputs: {issueKey: 'ACME-5897', clarificationNotes: text}, steps: {
            'clarification-rounds': {output: null}, 'intake-final': {output: null}, observe: {output: {task: {}}},
        }},
    ));
    assert.deepEqual(result.constraints.map(item => item.text), [text]);
});

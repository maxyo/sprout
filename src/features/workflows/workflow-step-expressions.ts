import type {CompiledWorkflowNode} from './engine/compiler';
import type {
    WorkflowSelectableValue,
    WorkflowValueSelectRow,
    WorkflowWith,
} from './engine/dsl';

/**
 * One evaluable position on a step. `expression` is a single `${...}` JavaScript
 * program, `template` a value tree that may embed several and may carry nested
 * select tables, `select` a conditional table that is the whole slot. The slot
 * label is the authoring path, so an error points back at the YAML.
 */
export type WorkflowStepEvaluable =
    | Readonly<{slot: string; kind: 'expression'; source: string; expect: 'bool' | 'any'}>
    | Readonly<{slot: string; kind: 'template'; value: WorkflowSelectableValue}>
    | Readonly<{slot: string; kind: 'select'; rows: readonly WorkflowValueSelectRow[]}>
    | Readonly<{slot: string; kind: 'code'; source: string; with: WorkflowWith | undefined; outputSchema: string}>;

export function collectWorkflowStepEvaluables(
    node: CompiledWorkflowNode,
): readonly WorkflowStepEvaluable[] {
    const definition = node.definition;
    const evaluables: WorkflowStepEvaluable[] = [];
    const expression = (slot: string, source: string, expect: 'bool' | 'any' = 'any'): void => {
        evaluables.push({slot, kind: 'expression', source, expect});
    };
    const template = (slot: string, value: WorkflowSelectableValue): void => {
        evaluables.push({slot, kind: 'template', value});
    };
    const withTransfer = (
        slot: string,
        value: WorkflowWith | undefined,
    ): void => {
        if (value === undefined) return;
        if (typeof value === 'string') {
            expression(slot, value);
            return;
        }
        template(slot, value);
    };

    if ('when' in definition && definition.when !== undefined) {
        expression('when', definition.when, 'bool');
    }
    for (const [index, assertion] of (definition.assert ?? []).entries()) {
        for (const [itemIndex, item] of assertion.items.entries()) {
            expression(`assert[${index}].items[${itemIndex}]`, item, 'bool');
        }
    }

    if ('tool' in definition || 'agent' in definition || 'workflow' in definition || 'code' in definition) {
        withTransfer('with', definition.with);
    }
    if ('agent' in definition) {
        if (definition.mounts !== undefined) expression('mounts', definition.mounts);
        if (definition.memoryDelivery !== undefined) expression('memoryDelivery', definition.memoryDelivery);
        const session = definition.session;
        if (session !== undefined && 'bindTo' in session) {
            template('session.bindTo', session.bindTo);
            if ('from' in session) expression('session.from', session.from);
        }
    }
    if ('branch' in definition) {
        expression('branch.value', definition.branch.value);
        for (const [index, branchCase] of definition.branch.cases.entries()) {
            if ('workflow' in branchCase.target) {
                withTransfer(`branch.cases[${index}].target.with`, branchCase.target.with);
            }
        }
        const branchDefault = definition.branch.default;
        if (branchDefault !== undefined && 'workflow' in branchDefault) {
            withTransfer('branch.default.with', branchDefault.with);
        }
    }
    if ('forEach' in definition) {
        expression('forEach.items', definition.forEach.items);
        expression('forEach.key', definition.forEach.key);
        withTransfer('forEach.with', definition.forEach.with);
    }
    if ('repeat' in definition) {
        template('repeat.initial', definition.repeat.initial);
        expression('repeat.until', definition.repeat.until, 'bool');
        withTransfer('repeat.with', definition.repeat.with);
    }
    if ('questionSet' in definition) {
        const questionSet = definition.questionSet;
        if (questionSet.when !== undefined) {
            expression('questionSet.when', questionSet.when, 'bool');
        }
        template('questionSet.idempotencyKey', questionSet.idempotencyKey);
        if (typeof questionSet.questions === 'string') {
            expression('questionSet.questions', questionSet.questions);
        } else {
            template('questionSet.questions', questionSet.questions);
        }
        if (typeof questionSet.responders === 'string') {
            expression('questionSet.responders', questionSet.responders);
        }
    }
    if ('code' in definition) {
        evaluables.push({slot: 'code', kind: 'code', source: definition.code,
            with: definition.with, outputSchema: definition.outputSchema});
    }
    if ('value' in definition) template('value', definition.value);
    if ('select' in definition) {
        evaluables.push({slot: 'select', kind: 'select', rows: definition.select});
    }
    return Object.freeze(evaluables);
}

/** Every `${...}` program a slot carries, for listing rather than evaluating. */
export function workflowStepEvaluableSources(
    evaluable: WorkflowStepEvaluable,
): readonly string[] {
    if (evaluable.kind === 'expression') return [evaluable.source];
    if (evaluable.kind === 'code') return [];
    if (evaluable.kind === 'select') {
        return evaluable.rows.flatMap((row) => [
            ...(row.when === undefined ? [] : [row.when]),
            ...collectTemplateSources(row.value),
        ]);
    }
    return collectTemplateSources(evaluable.value);
}

function collectTemplateSources(value: WorkflowSelectableValue): readonly string[] {
    if (typeof value === 'string') return value.includes('${') ? [value] : [];
    if (Array.isArray(value)) return value.flatMap(collectTemplateSources);
    if (value !== null && typeof value === 'object') {
        return Object.values(value).flatMap(collectTemplateSources);
    }
    return [];
}

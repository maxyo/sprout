import {Document, isMap, parseDocument} from 'yaml';
import {z} from 'zod';

const StepSchema = z.record(z.string(), z.json());
const SourceSchema = z.looseObject({steps: z.record(z.string(), StepSchema)});
const kinds = ['agent', 'tool', 'workflow', 'branch', 'loop', 'parallel', 'wait', 'value', 'code'] as const;
export function readWorkflowDocument(yaml: string) {
    const document = parseDocument(yaml, {uniqueKeys: true});
    if (document.errors.length) throw new Error(document.errors.map((error) => error.message).join('\n'));
    const source = SourceSchema.parse(document.toJS({maxAliasCount: 100}));
    const steps = Object.entries(source.steps).map(([id, step]) => ({
        id,
        kind: kinds.find((key) => key in step) ?? 'step',
        dependencies: z.array(z.string()).catch([]).parse(step.after),
    }));
    return {document, source, steps};
}
export function setWorkflowDependency(yaml: string, sourceId: string, targetId: string, remove = false): string {
    const parsed = readWorkflowDocument(yaml);
    if (sourceId === targetId) throw new Error('Шаг не может зависеть от самого себя');
    if (
        !Object.prototype.hasOwnProperty.call(parsed.source.steps, sourceId) ||
        !Object.prototype.hasOwnProperty.call(parsed.source.steps, targetId)
    )
        throw new Error('Шаг не найден');
    const current = parsed.steps.find((step) => step.id === targetId)?.dependencies ?? [];
    const next = remove ? current.filter((id) => id !== sourceId) : [...new Set([...current, sourceId])];
    const dependencies = new Map(
        parsed.steps.map((step) => [step.id, step.id === targetId ? next : step.dependencies]),
    );
    const completed = new Set<string>();
    const visit = (id: string, path: Set<string>): void => {
        if (path.has(id)) throw new Error('Связь создаёт цикл. Для повторений используйте loop.');
        if (completed.has(id)) return;
        const branch = new Set(path).add(id);
        for (const dependency of dependencies.get(id) ?? []) visit(dependency, branch);
        completed.add(id);
    };
    visit(targetId, new Set());
    if (next.length) parsed.document.setIn(['steps', targetId, 'after'], next);
    else parsed.document.deleteIn(['steps', targetId, 'after']);
    return parsed.document.toString();
}
export function updateWorkflowStep(yaml: string, id: string, stepYaml: string): string {
    const {document, source} = readWorkflowDocument(yaml);
    if (!Object.prototype.hasOwnProperty.call(source.steps, id)) throw new Error('Шаг не найден');
    const replacement = parseDocument(stepYaml);
    if (replacement.errors.length || !isMap(replacement.contents))
        throw new Error('Шаг должен быть корректным YAML-объектом');
    StepSchema.parse(replacement.toJS({maxAliasCount: 100}));
    document.setIn(['steps', id], replacement.contents);
    return document.toString();
}
export function addWorkflowStep(yaml: string, id: string, kind: string): string {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(id)) throw new Error('Используйте буквы, цифры, дефис и подчёркивание');
    const {document, source} = readWorkflowDocument(yaml);
    if (Object.prototype.hasOwnProperty.call(source.steps, id)) throw new Error('Шаг с таким именем уже существует');
    const step = kind === 'code'
        ? {with: {}, code: 'return {result: ""};', outputSchema: {
            type: 'object', properties: {result: {type: 'string'}}, required: ['result'], additionalProperties: false,
        }}
        : kind === 'value' ? {value: {result: ''}} : {[kind]: '', with: {}};
    document.setIn(['steps', id], step);
    return document.toString();
}
export const newWorkflowYaml = `dslVersion: 3
name: new-workflow
entrypoint: true
agents: {}
inputSchema:
  type: object
  additionalProperties: false
  properties: {}
outputSchema:
  type: object
  additionalProperties: false
  properties:
    status: { type: string }
  required: [status]
steps:
  result:
    value:
      status: ready
returns:
  status: \${steps.result.output.status}
`;

export function workflowStepYaml(yaml: string, id: string): string {
    const {document} = readWorkflowDocument(yaml);
    const node = document.getIn(['steps', id], true);
    if (!isMap(node)) throw new Error('Шаг не найден');
    return new Document(node.clone()).toString();
}

export function removeWorkflowStep(yaml: string, id: string): string {
    const {document, steps} = readWorkflowDocument(yaml);
    document.deleteIn(['steps', id]);
    for (const step of steps) {
        if (step.id === id || !step.dependencies.includes(id)) continue;
        const remaining = step.dependencies.filter((dependency) => dependency !== id);
        if (remaining.length) document.setIn(['steps', step.id, 'after'], remaining);
        else document.deleteIn(['steps', step.id, 'after']);
    }
    return document.toString();
}

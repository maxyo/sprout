import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {dump as dumpYaml, JSON_SCHEMA} from 'js-yaml';
import {
    buildWorkflowCatalog,
    WorkflowCatalogBuildError,
} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {
    discoverWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {workflowEngineContractArtifact} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    materializeDynamicWorkflowDsl,
    WorkflowDialogNotLoweredError,
} from '../../../src/features/workflows/engine/dsl';
import {evaluateWorkflowCodeAsync} from '../../../src/features/workflows/engine/expression';
import {trySynthesizeZodFromJsonSchema} from '../../../src/features/workflows/engine/json-schema-zod-synthesis';
import {
    WORKFLOW_DIALOG_STATE_CONTRACT_ID,
    WORKFLOW_DIALOG_TURN_CONTRACT_ID,
    WorkflowDialogStateSchema,
} from '../../../src/features/workflows/engine/workflow-dialog';
import {closeWorkflowScriptPool} from '../../../src/features/workflows/engine/workflow-script-runtime';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';

after(closeWorkflowScriptPool);

const INPUT_CONTRACT = 'sprout://contracts/dialog-test-input';
const OUTPUT_CONTRACT = 'sprout://contracts/dialog-test-output';

const AGENT_DEFINITION = `
agents:
  definitions:
    - name: interviewer
      identity:
        description: Interviews the person.
        task: Ask one question at a time.
      llm:
        provider: openai
        model: gpt-5.6-mini
        parameters:
          temperature: 0
      runtime:
        mode: direct
      tools: []
      requiredIntegrations: []
      delegation:
        delegable: false`;

function dialogWorkflow(dialog: string, extraSteps = ''): string {
    return `
dslVersion: 3
name: dialog-test
${AGENT_DEFINITION}
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  warmup:
    agent: interviewer
    outputSchema: ${WORKFLOW_DIALOG_TURN_CONTRACT_ID}
    session:
      policy: prefer
      strategy: fresh
      bindTo: \${inputs.topic}
    with:
      topic: \${inputs.topic}
  interview:
    dialog:
${dialog}
${extraSteps}
returns:
  turns: \${steps.interview.output.accumulator.turns}
`;
}

const DEFAULT_DIALOG = `      agent: interviewer
      idempotencyKey: \${inputs.topic}
      maxTurns: 15
      turnTimeoutMs: 3600000
      session:
        forkOf: warmup
        bindTo: \${inputs.topic}
      with:
        topic: \${inputs.topic}`;

function discover(root: string, workflowYaml: string): DiscoveredWorkflowPackage {
    const packageRoot = path.join(root, 'dialog-package');
    const workflowPath = path.join(packageRoot, 'workflows', 'dialog', 'workflow.yaml');
    mkdirSync(path.dirname(workflowPath), {recursive: true});
    writeFileSync(workflowPath, workflowYaml, 'utf8');
    const contracts = [
        {
            $id: INPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
            required: ['topic'],
            properties: {topic: {type: 'string', minLength: 1, description: 'Topic.'}},
        },
        {
            $id: OUTPUT_CONTRACT,
            type: 'object',
            additionalProperties: false,
            required: ['turns'],
            properties: {turns: {type: 'integer', description: 'Turns taken.'}},
        },
    ];
    contracts.forEach((contract, index) => {
        const contractPath = path.join(packageRoot, 'contracts', `contract-${index}.schema.yaml`);
        mkdirSync(path.dirname(contractPath), {recursive: true});
        writeFileSync(contractPath, dumpYaml({
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            ...contract,
        }, {schema: JSON_SCHEMA, noRefs: true, lineWidth: -1}), 'utf8');
    });
    return discoverWorkflowPackage(packageRoot, {
        name: '@test/dialog',
        version: '1.0.0',
        engineRange: '^3.0.0',
        workflows: './workflows',
        contracts: './contracts',
        dependencies: [],
    });
}

function build(workflowYaml: string): ReturnType<typeof buildWorkflowCatalog> {
    const root = mkdtempSync(path.join(os.tmpdir(), 'workflow-dialog-'));
    try {
        const discovered = discover(root, workflowYaml);
        const registry = new ZodContractRegistry();
        for (const contract of discovered.contracts) {
            const synthesized = trySynthesizeZodFromJsonSchema(contract.contractId, contract.schema);
            assert.ok(synthesized.ok);
            registry.register({
                contractId: contract.contractId,
                schemaDigest: stableSha256(contract.schema),
            }, synthesized.schema);
        }
        return buildWorkflowCatalog([discovered], {zodContracts: registry});
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

void test('dialog lowers into a synthesized persisted repeat over turn, reply and fold', () => {
    const catalog = build(dialogWorkflow(DEFAULT_DIALOG));
    const root = catalog.workflows.find(({name}) => name === 'dialog-test');
    assert.ok(root);
    const interview = root.graph.nodes.find(({id}) => id === 'interview');
    assert.ok(interview);
    assert.equal(interview.kind, 'repeat');
    assert.ok('repeat' in interview.definition);
    const repeat = interview.definition.repeat;
    assert.equal(repeat.maxIterations, 15);
    assert.equal(repeat.synthesizedBy, 'dialog');
    assert.equal(repeat.execution, 'persistedChild');
    assert.equal(repeat.workflow, 'dialog-test/inline/interview-dialog');
    assert.deepEqual(interview.dependencies, ['warmup']);

    const child = catalog.workflows.find(({name}) => name === repeat.workflow);
    assert.ok(child);
    assert.equal(child.graph.outputSchema, WORKFLOW_DIALOG_STATE_CONTRACT_ID);
    assert.deepEqual(child.graph.nodes.map(({id, kind}) => [id, kind]), [
        ['turn', 'agent'],
        ['reply', 'questionSet'],
        ['fold', 'code'],
    ]);
    const reply = child.graph.nodes.find(({id}) => id === 'reply');
    assert.ok(reply && 'questionSet' in reply.definition);
    assert.equal(reply.definition.questionSet.mode, 'reply');
    assert.equal(reply.definition.questionSet.onTimeout, 'return');
    const turn = child.graph.nodes.find(({id}) => id === 'turn');
    assert.ok(turn && 'agent' in turn.definition);
    assert.equal(turn.definition.outputSchema, WORKFLOW_DIALOG_TURN_CONTRACT_ID);
    assert.deepEqual(turn.definition.session, {
        policy: 'prefer',
        strategy: 'fork',
        from: '${inputs.state.sessionRef}',
        bindTo: '${inputs.binding}',
    });
    assert.ok(workflowEngineContractArtifact(WORKFLOW_DIALOG_TURN_CONTRACT_ID));
    assert.ok(workflowEngineContractArtifact(WORKFLOW_DIALOG_STATE_CONTRACT_ID));
});

void test('dialog turn caps: only the synthesized loop may exceed the repeat cap', () => {
    assert.throws(
        () => build(dialogWorkflow(DEFAULT_DIALOG.replace('maxTurns: 15', 'maxTurns: 21'))),
        (error: unknown) => error instanceof WorkflowCatalogBuildError && /maxTurns/u.test(error.message),
    );
    assert.throws(
        () => build(dialogWorkflow(DEFAULT_DIALOG, `
  loop:
    repeat:
      initial:
        transcript: []
        sessionRef: null
        turns: 0
        finished: false
        endedBy: null
        summary: null
      until: \${accumulator.finished}
      maxIterations: 12
      execution: persistedChild
      synthesizedBy: dialog
      workflow: dialog-test/inline/interview-dialog`)),
        (error: unknown) => error instanceof WorkflowCatalogBuildError && /synthesizedBy/u.test(error.message),
    );
    assert.throws(
        () => materializeDynamicWorkflowDsl({
            dslVersion: 3,
            name: 'dynamic-dialog',
            inputSchema: INPUT_CONTRACT,
            outputSchema: OUTPUT_CONTRACT,
            steps: {
                interview: {
                    dialog: {
                        agent: 'interviewer',
                        idempotencyKey: 'key',
                        maxTurns: 2,
                        turnTimeoutMs: 1000,
                    },
                },
            },
            returns: {},
        }),
        WorkflowDialogNotLoweredError,
    );
});

void test('dialog rejects a required session without a first-turn source', () => {
    assert.throws(
        () => build(dialogWorkflow(DEFAULT_DIALOG.replace(
            `      session:
        forkOf: warmup
        bindTo: \${inputs.topic}`,
            `      session:
        policy: required`,
        ))),
        (error: unknown) => error instanceof WorkflowCatalogBuildError
            && /required dialog session/u.test(error.message),
    );
});

void test('dialog fold records each ending and threads the session', async () => {
    const catalog = build(dialogWorkflow(DEFAULT_DIALOG));
    const child = catalog.workflows.find(({name}) => name === 'dialog-test/inline/interview-dialog');
    const fold = child?.graph.nodes.find(({id}) => id === 'fold');
    assert.ok(fold && 'code' in fold.definition);
    const code = fold.definition.code;
    const state = {
        transcript: [],
        sessionRef: 'checkpoint-0',
        turns: 0,
        finished: false,
        endedBy: null,
        summary: null,
    };
    const ask = {action: 'ask', message: 'Which service?', summary: 'nothing yet'};
    const answered = (reply: string | null) => reply === null ? null : {
        questionSetId: 'qs',
        questionSetRevision: 1,
        answers: [{
            answerId: 'a',
            answerOrdinal: 1,
            waitRequestId: 'w',
            responderUserId: 'user-1',
            response: {reply},
        }],
    };
    const run = async (input: Record<string, unknown>) => WorkflowDialogStateSchema.parse(
        await evaluateWorkflowCodeAsync(code, {
            state,
            agentTurn: ask,
            reply: answered('billing'),
            sessionRef: 'checkpoint-1',
            turnNumber: 1,
            lastTurn: false,
            ...input,
        }),
    );

    const continued = await run({});
    assert.equal(continued.finished, false);
    assert.equal(continued.endedBy, null);
    assert.equal(continued.sessionRef, 'checkpoint-1');
    assert.deepEqual(continued.transcript.map(({role, text}) => [role, text]), [
        ['agent', 'Which service?'],
        ['user', 'billing'],
    ]);
    assert.equal((await run({agentTurn: {...ask, action: 'finish'}, reply: null})).endedBy, 'agent');
    assert.equal((await run({reply: answered(' __finish__ ')})).endedBy, 'user_finish');
    assert.equal((await run({reply: null})).endedBy, 'timeout');
    assert.equal((await run({lastTurn: true, reply: null})).endedBy, 'max_turns');
    assert.equal((await run({sessionRef: null})).sessionRef, 'checkpoint-0');
});

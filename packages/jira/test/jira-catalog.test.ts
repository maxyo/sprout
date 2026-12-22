import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
    buildWorkflowCatalog,
} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {
    loadWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {
    materializePackageModules,
    resolvePackageToolCompilationDescriptor,
} from '../../../src/features/workflows/catalog/package-module-loader';

type JiraCatalog = ReturnType<typeof buildWorkflowCatalog>;
type JiraCatalogWorkflow = JiraCatalog['workflows'][number];
type JiraCatalogStep = JiraCatalogWorkflow['graph']['nodes'][number];

function requireStep(workflow: JiraCatalogWorkflow, stepId: string): JiraCatalogStep {
    const step = workflow.graph.nodes.find(({id}) => id === stepId);
    assert.ok(step, stepId);
    return step;
}

const JIRA_DEPENDENCY_CLOSURE = [
    'core',
    'scm',
    'confluence',
    'jira',
] as const;

let cachedCatalog: JiraCatalog | undefined;

function buildJiraCatalog(): JiraCatalog {
    if (cachedCatalog !== undefined) return cachedCatalog;
    const materialization = materializePackageModules(
        JIRA_DEPENDENCY_CLOSURE.map((name) =>
            loadWorkflowPackage(path.resolve(__dirname, '..', '..', name))
        ),
    );
    cachedCatalog = buildWorkflowCatalog(materialization.packages, {
        resolveAgentConfig: () => undefined,
        resolveToolDescriptor: (request) =>
            resolvePackageToolCompilationDescriptor(materialization, request),
        zodContracts: materialization.registries.zodContracts,
        contractSynthesisFailures: materialization.synthesisFailures,
    });
    return cachedCatalog;
}

void test('Jira planning is one workflow that owns the whole cycle', () => {
    const catalog = buildJiraCatalog();

    assert.deepEqual(
        catalog.workflows
            .filter(({packageName}) => packageName === '@sprout/jira')
            .map(({name}) => name)
            .sort(),
        ['jira-develop', 'jira-intake-clarification', 'jira-plan-task'],
    );

    const workflow = catalog.workflows.find(({name}) => name === 'jira-plan-task');
    assert.ok(workflow);
    assert.equal(workflow.packageName, '@sprout/jira');

    const reObserve = workflow.graph.nodes.find(({id}) => id === 're-observe');
    assert.ok(reObserve);
    assert.ok(
        reObserve.dependencies.includes('plan'),
        'the freshness read must happen after planning, its review and its decision complete',
    );

    // The publication is bound to the one launch approval, so a planning run
    // asks for consent once rather than mid-flight.
    const publish = workflow.graph.nodes.find(({id}) => id === 'publish');
    assert.ok(publish && 'tool' in publish.definition);
    assert.equal(publish.definition.tool, 'upsert_jira_description_block');
    // `approval: inherited` lowers to an execution approval of none: the step
    // joins the single launch grant instead of raising its own card.
    assert.equal(publish.definition.mutation?.executionApproval, 'none');
    assert.equal(publish.definition.mutation?.onFailure, 'return');
    assert.ok(publish.dependencies.includes('guard'));

    // A current observation survives an unplannable outcome independently of publication.
    const remember = workflow.graph.nodes.find(({id}) => id === 'remember');
    assert.ok(remember && 'tool' in remember.definition);
    assert.equal(remember.definition.tool, 'memory_remember');
    assert.equal(remember.definition.when, '${steps["source-stable"].output}');
    assert.ok(remember.dependencies.includes('source-stable'));
    assert.equal(remember.dependencies.includes('plannable'), false);
    assert.equal(remember.dependencies.includes('publish'), false);

    const recall = workflow.graph.nodes.find(({id}) => id === 'memory-context');
    assert.ok(recall && 'tool' in recall.definition);
    assert.equal(recall.definition.tool, 'memory_recall');
});

void test('Jira intake is a read-only agent step with an exact delegation allowlist', () => {
    const catalog = buildJiraCatalog();
    const workflow = catalog.workflows.find(({name}) => name === 'jira-plan-task');
    assert.ok(workflow);

    const intake = workflow.graph.nodes.find(({id}) => id === 'intake');
    assert.ok(intake && 'agent' in intake.definition);
    assert.equal(intake.definition.agent, 'task-intake');
    // Read-only is what removes every mutation from the published catalog and
    // what lets the agent declare host tools such as ask_user at all.
    assert.equal(intake.definition.toolMode, 'read_only');
    assert.deepEqual(intake.definition.delegates, [
        '@sprout/jira/jira-master',
        '@sprout/confluence/confluence-master',
        '@sprout/scm/scm-master',
    ]);
    assert.equal(intake.definition.outputSchema, 'sprout://contracts/jira-task-intake');
});

void test('the Jira planning input is inline and the intake contract carries the shared parts', () => {
    const catalog = buildJiraCatalog();
    const workflow = catalog.workflows.find(({name}) => name === 'jira-plan-task');
    assert.ok(workflow);

    // The envelope is declared inline because it has exactly one reader.
    assert.match(workflow.graph.inputSchema, /^sprout:\/\/inline-contracts\//u);
    const compiledInput = catalog.contracts.find(
        ({contractId}) => contractId === workflow.graph.inputSchema,
    );
    assert.ok(compiledInput);
    const inputSchema = compiledInput.schema as Readonly<{
        properties: Readonly<Record<string, unknown>>;
        required: readonly string[];
        additionalProperties: unknown;
    }>;
    assert.equal(inputSchema.additionalProperties, false);
    // Only the issue is required; everything else has a deliberate default.
    assert.deepEqual([...inputSchema.required], ['issueKey']);
    assert.deepEqual([...Object.keys(inputSchema.properties)].sort(), [
        'baseRef',
        'clarificationNotes',
        'issueKey',
        'planEdits',
        'repository',
        'requireAcceptanceCriteria',
        'researchDepth',
        'review',
    ]);
    // The edits arrive as a reference to the interpreter's own output contract,
    // never as an expanded copy: the two ends of that hand-off must not drift.
    assert.deepEqual(
        (inputSchema.properties.planEdits as Readonly<{
            anyOf?: ReadonlyArray<Readonly<{$ref?: string; type?: string}>>;
        }>).anyOf?.map((option) => option.$ref ?? option.type),
        ['sprout://contracts/jira-plan-edit-inputs', 'null'],
    );

    // Asserting on the compiled contract, not the YAML text, is what proves the
    // cross-package $ref survived lowering and resolved against the registered id.
    const intake = catalog.contracts.find(
        ({contractId}) => contractId === 'sprout://contracts/jira-task-intake',
    );
    assert.ok(intake);
    const intakeSchema = intake.schema as Readonly<{
        properties: Readonly<Record<string, Readonly<{$ref?: string}>>>;
        required: readonly string[];
    }>;
    assert.equal(
        intakeSchema.properties.repositoryContext?.$ref,
        'sprout://contracts/scm-planning-repository-context',
    );
    assert.equal(
        intakeSchema.properties.documents?.$ref,
        'sprout://contracts/confluence-planning-documents',
    );
    // Provider strict structured output rejects an optional property, so the
    // agent contract has to require every one of them.
    assert.deepEqual(
        [...intakeSchema.required].sort(),
        [...Object.keys(intakeSchema.properties)].sort(),
    );
});

void test('planning does not write a comment about the plan', () => {
    const catalog = buildJiraCatalog();

    // The plan belongs in the issue description itself. A second artifact
    // claiming to be the plan is a reader-facing bug. `jira-develop` does
    // comment, but about what one run did — which is a remark about the task,
    // not a statement of it.
    const planningToolIds = jiraToolIds(catalog, 'jira-plan-task');
    assert.equal(planningToolIds.includes('upsert_jira_workflow_comment'), false);
    assert.ok(planningToolIds.includes('upsert_jira_description_block'));

    const developToolIds = jiraToolIds(catalog, 'jira-develop');
    assert.equal(developToolIds.includes('upsert_jira_description_block'), false);
    assert.ok(developToolIds.includes('upsert_jira_workflow_comment'));
});

function jiraToolIds(catalog: JiraCatalog, workflowName: string): string[] {
    const workflow = catalog.workflows.find(({name}) => name === workflowName);
    assert.ok(workflow, workflowName);
    return workflow.graph.nodes
        .flatMap(({toolDescriptor}) => toolDescriptor === undefined ? [] : [toolDescriptor])
        .map(({toolId}) => toolId);
}

void test('jira-develop binds its Jira writes to one launch approval', () => {
    const catalog = buildJiraCatalog();
    const workflow = catalog.workflows.find(({name}) => name === 'jira-develop');
    assert.ok(workflow);
    assert.equal(workflow.packageName, '@sprout/jira');

    // The two transitions and the comment join the single launch grant instead
    // of interrupting the run three times. `transition_jira_issue` keeps its
    // critical floor, so that one card is critical — which is the honest price
    // of a workflow that moves the ticket.
    for (const stepId of ['start', 'progress-start', 'progress-review', 'progress-result', 'finish', 'comment']) {
        const step = requireStep(workflow, stepId);
        assert.ok('tool' in step.definition, stepId);
        // `inherited` lowers to an execution approval of none: the step is on
        // the launch manifest rather than raising its own card.
        assert.equal(step.definition.mutation?.executionApproval, 'none', stepId);
        // Every one of them is a report, not a gate: a status the project does
        // not offer must not cost the implementation.
        assert.equal(step.definition.mutation?.onFailure, 'return', stepId);
    }

    // Both children are separate persisted runs. Planning has to be, because an
    // `inherited` step inside a nested child fails at runtime — the approval
    // manifest belongs to the root of a run.
    for (const stepId of ['plan', 'develop']) {
        const step = requireStep(workflow, stepId);
        assert.ok('workflow' in step.definition, stepId);
        assert.equal(step.definition.execution, 'persistedChild', stepId);
    }

    // The ticket moves and the progress block is published before the work,
    // not alongside it.
    const progressStart = workflow.graph.nodes.find(({id}) => id === 'progress-start');
    assert.ok(progressStart?.dependencies.includes('start'));
    const develop = workflow.graph.nodes.find(({id}) => id === 'develop');
    assert.ok(develop?.dependencies.includes('progress-start'));
    // Review is entered only after the audited revision is confirmed ready.
    const finish = workflow.graph.nodes.find(({id}) => id === 'finish');
    assert.ok(finish?.dependencies.includes('ready'));
    assert.ok(requireStep(workflow, 'ready').dependencies.includes('confirmed-change'));
});

// An edited plan block is the one case where `jira-develop` runs a model of its
// own: the diff is interpreted into planner inputs, and the plan itself is never
// routed through a prompt.
void test('jira-develop interprets a hand-edited plan block into planner inputs', () => {
    const catalog = buildJiraCatalog();
    const workflow = catalog.workflows.find(({name}) => name === 'jira-develop');
    assert.ok(workflow);

    const interpret = requireStep(workflow, 'interpret-edits');
    assert.ok('agent' in interpret.definition);
    assert.equal(interpret.definition.agent, 'plan-edit-interpreter');
    assert.equal(
        interpret.definition.outputSchema,
        'sprout://contracts/jira-plan-edit-inputs',
    );
    // It reads the diff and nothing else about the plan, and it only runs when
    // there is an edit to read.
    assert.deepEqual([...interpret.dependencies], ['observe']);
    assert.ok(interpret.definition.when !== undefined);

    // Planning consumes the interpretation, so an edit is what makes the reused
    // plan unusable and what the replan is told about.
    const plan = requireStep(workflow, 'plan');
    assert.ok(plan.dependencies.includes('interpret-edits'));
    const stored = requireStep(workflow, 'stored');
    assert.ok(stored.dependencies.includes('observe'));

    // The local agent is declared by the workflow that owns the decision, and
    // it is a pure interpreter: no tools, no integrations, not delegable.
    const agent = workflow.agents.find(({name}) => name === 'plan-edit-interpreter');
    assert.ok(agent);
    assert.deepEqual([...agent.tools], []);
    assert.deepEqual([...agent.requiredIntegrations], []);
    assert.equal(agent.runtime.mode, 'direct');
    assert.equal(agent.delegation?.delegable, false);
});

void test('the jira-develop contracts compile against their referenced parts', () => {
    const catalog = buildJiraCatalog();
    const contract = (contractId: string) => {
        const found = catalog.contracts.find((entry) => entry.contractId === contractId);
        assert.ok(found, contractId);
        return found.schema as Readonly<{
            properties: Readonly<Record<string, Readonly<{
                $ref?: string;
                anyOf?: ReadonlyArray<Readonly<{$ref?: string; type?: string}>>;
                enum?: readonly string[];
            }>>>;
            required: readonly string[];
            additionalProperties: unknown;
        }>;
    };

    // The stored plan is the machine-readable half of publication, so its plan
    // must stay a reference: an expanded copy would drift away from
    // `technical-plan` the moment that contract changes, and the whole point of
    // the property is that it round-trips the exact value.
    const stored = contract('sprout://contracts/jira-stored-plan');
    assert.equal(stored.properties.plan?.$ref, 'sprout://contracts/technical-plan');
    assert.deepEqual(
        [...stored.required].sort(),
        ['baseRef', 'plan', 'repository', 'version'],
    );

    // The observation reaches the plan through the same reference rather than
    // restating it, and admits its absence explicitly.
    const observation = contract('sprout://contracts/jira-issue-observation');
    assert.deepEqual(
        (observation.properties.storedPlan?.anyOf ?? []).map((option) =>
            option.$ref ?? option.type),
        ['sprout://contracts/jira-stored-plan', 'null'],
    );

    // The outcome carries the implementation whole, from the core contract that
    // owns it, so a caller reads the same three states `develop` reports.
    const output = contract('sprout://contracts/jira-develop-output');
    assert.deepEqual(
        (output.properties.implementation?.anyOf ?? []).map((option) =>
            option.$ref ?? option.type),
        ['sprout://contracts/implementation-stage-result', 'null'],
    );
    assert.equal(output.additionalProperties, false);
    assert.deepEqual([...(output.properties.status?.enum ?? [])], [
        'developed',
        'blocked',
        'plan_not_ready',
        'not_plannable',
    ]);

    // Planning now names the source it planned against, because `jira-develop`
    // hands exactly that repository and base to `develop`.
    const planOutput = contract('sprout://contracts/jira-plan-task-output');
    assert.ok([...planOutput.required].includes('repository'));
    assert.ok([...planOutput.required].includes('baseRef'));

    // A replan forced by a hand edit is a reportable outcome of its own, so the
    // code has to exist in the contract a caller reads and not only in the graph.
    assert.ok(
        [...(output.properties.reasonCode?.enum ?? [])]
            .includes('stored_plan_edited_replanned'),
    );

    // The interpreter's output contract admits no optional property: a provider
    // strict structured output rejects one, so "nothing to say" is an empty
    // string or an empty list.
    const editInputs = contract('sprout://contracts/jira-plan-edit-inputs');
    assert.equal(editInputs.additionalProperties, false);
    assert.deepEqual(
        [...editInputs.required].sort(),
        ['constraints', 'removedIntent', 'requirements', 'summary'],
    );

    contract('sprout://contracts/jira-develop-resolution');
});

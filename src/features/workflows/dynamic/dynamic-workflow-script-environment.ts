import {inferWorkflowScriptOutputTypes} from '../engine/contract-compatibility';
import {WORKFLOW_STEP_RUNTIME_SCRIPT_FIELDS} from '../engine/workflow-step-runtime';
import {
    isHandledMutationNode,
    type WorkflowExpressionProgramEnvironmentRequest,
} from '../engine/compiler';
import {compileZodScriptType, type ZodScriptCompilation, type ZodScriptNamedType} from '../engine/zod-script-bridge';
import type {ZodContractRegistry} from '../engine/zod-contract-registry';
import {trySynthesizeZodFromJsonSchema} from '../engine/json-schema-zod-synthesis';
import {
    createWorkflowScriptTypeEnvironmentDescriptor,
    WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
    workflowScriptSyntheticTypeName,
    type WorkflowScriptTypeEnvironmentDescriptor,
} from '../engine/workflow-script-type-environment';

export type DynamicWorkflowScriptContractIdentity = Readonly<{
    contractId: string;
    schemaDigest: string;
}>;

type EnvironmentContract = DynamicWorkflowScriptContractIdentity & Readonly<{
    role: string;
}>;

type CompiledEnvironmentContract = EnvironmentContract & Readonly<{
    compilation: ZodScriptCompilation;
    scriptType: string;
    environmentDigest: string;
}>;

export function compileDynamicWorkflowScriptEnvironment(input: Readonly<{
    request: WorkflowExpressionProgramEnvironmentRequest;
    registry: ZodContractRegistry;
    contractIdentities: ReadonlyMap<string, DynamicWorkflowScriptContractIdentity>;
    contractSchemas: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
    childOutputContracts: ReadonlyMap<string, string>;
}>): WorkflowScriptTypeEnvironmentDescriptor {
    const {request} = input;
    if (request.expressionPrograms.length === 0 && !request.nodes.some((node) => 'code' in node.definition)) {
        return createWorkflowScriptTypeEnvironmentDescriptor({namedTypes: [], variables: []});
    }

    const environmentContracts = new Map<string, EnvironmentContract>();
    const addContract = (role: string, contractId: string): void => {
        const identity = input.contractIdentities.get(contractId);
        if (identity === undefined) {
            throw new Error(
                `Workflow "${request.workflowName}" references unavailable contract `
                + `"${contractId}" for SCRIPT role "${role}".`,
            );
        }
        environmentContracts.set(
            `${role.length}:${role}${identity.contractId}\u0000${identity.schemaDigest}`,
            {...identity, role},
        );
    };
    addContract('inputs', request.inputSchema);
    addContract('returns', request.outputSchema);

    const nodesById = new Map(request.nodes.map((node) => [node.id, node]));
    const visitedSteps = new Set<string>();
    const addChildOutput = (role: string, workflowName: string): void => {
        const contractId = input.childOutputContracts.get(workflowName);
        if (contractId === undefined) {
            throw new Error(
                `Workflow "${request.workflowName}" references unavailable public child `
                + `workflow "${workflowName}".`,
            );
        }
        addContract(role, contractId);
    };
    const addStepOutput = (stepId: string): void => {
        if (visitedSteps.has(stepId)) return;
        visitedSteps.add(stepId);
        const node = nodesById.get(stepId);
        if (node === undefined) {
            throw new Error(
                `Workflow "${request.workflowName}" SCRIPT environment references missing step `
                + `"${stepId}".`,
            );
        }
        const definition = node.definition;
        if ('outputSchema' in definition && definition.outputSchema !== undefined) {
            addContract(`steps.${stepId}.output`, definition.outputSchema);
            return;
        }
        if ('workflow' in definition) {
            addChildOutput(`steps.${stepId}.output`, definition.workflow);
            return;
        }
        if ('forEach' in definition) {
            addChildOutput(`steps.${stepId}.output.items`, definition.forEach.workflow);
            return;
        }
        if ('repeat' in definition) {
            addChildOutput(`steps.${stepId}.output.accumulator`, definition.repeat.workflow);
            return;
        }
        if (!('branch' in definition)) return;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
        ]) {
            if ('workflow' in target) {
                addChildOutput(`steps.${stepId}.output.branch.${target.workflow}`, target.workflow);
            } else {
                addStepOutput(target.step);
            }
        }
    };
    for (const node of request.nodes) addStepOutput(node.id);

    const contractRefDigests = new Map(
        [...input.contractIdentities].map(([contractId, identity]) => [
            contractId,
            identity.schemaDigest,
        ]),
    );
    const compiledByIdentity = new Map<string, ZodScriptCompilation>();
    const contracts = [...environmentContracts.values()]
        .sort((left, right) =>
            left.role.localeCompare(right.role)
            || left.contractId.localeCompare(right.contractId)
            || left.schemaDigest.localeCompare(right.schemaDigest)
        )
        .map((binding): CompiledEnvironmentContract => {
            const key = `${binding.contractId}\u0000${binding.schemaDigest}`;
            let compilation = compiledByIdentity.get(key);
            if (compilation === undefined) {
                const registered = input.registry.get(binding);
                if (registered === undefined) {
                    const sourceSchema = input.contractSchemas.get(binding.contractId);
                    const synthesis = sourceSchema === undefined
                        ? undefined : trySynthesizeZodFromJsonSchema(binding.contractId, sourceSchema);
                    const diagnostic = synthesis?.ok === false ? ` ${synthesis.error.message}.` : '';
                    throw new Error(
                        `Workflow "${request.workflowName}" SCRIPT environment requires exact `
                        + `Zod backing for ${binding.role} contract "${binding.contractId}" `
                        + `(${binding.schemaDigest}).${diagnostic}`,
                    );
                }
                compilation = compileZodScriptType(registered.schema, {
                    registry: input.registry,
                    contractId: binding.contractId,
                    schemaDigest: binding.schemaDigest,
                    contractRefDigests,
                });
                compiledByIdentity.set(key, compilation);
            }
            return {
                ...binding,
                compilation,
                scriptType: compilation.scriptType,
                environmentDigest: compilation.environmentDigest,
            };
        });
    const outputTypes = inferWorkflowScriptOutputTypes({workflowName: request.workflowName, inputSchema: request.inputSchema,
        nodes: request.nodes, contracts: input.contractSchemas, childOutputContracts: input.childOutputContracts});
    return buildEnvironmentDescriptor(request, contracts, outputTypes);
}

function buildEnvironmentDescriptor(
    request: WorkflowExpressionProgramEnvironmentRequest,
    contracts: readonly CompiledEnvironmentContract[],
    outputTypes: ReadonlyMap<string, string>,
): WorkflowScriptTypeEnvironmentDescriptor {
    const namedTypes: ZodScriptNamedType[] = contracts.flatMap(({compilation}) =>
        compilation.namedTypes
    );
    const contractsByRole = new Map(contracts.map((contract) => [contract.role, contract]));
    const syntheticType = (
        role: string,
        fields: Readonly<Record<string, string>>,
    ): string => {
        const name = workflowScriptSyntheticTypeName(request.workflowName, role, fields);
        namedTypes.push(Object.freeze({name, fields: Object.freeze({...fields})}));
        return name;
    };
    const requiredRoleType = (role: string): string => {
        const contract = contractsByRole.get(role);
        if (contract !== undefined) return contract.scriptType;
        throw new Error(
            `Workflow "${request.workflowName}" SCRIPT environment is missing role "${role}".`,
        );
    };
    const nodeOutputType = (
        node: WorkflowExpressionProgramEnvironmentRequest['nodes'][number],
    ): string => {
        const definition = node.definition;
        if ('outputSchema' in definition && definition.outputSchema !== undefined) {
            return requiredRoleType(`steps.${node.id}.output`);
        }
        if ('workflow' in definition) return requiredRoleType(`steps.${node.id}.output`);
        if ('forEach' in definition) {
            const childOutput = requiredRoleType(`steps.${node.id}.output.items`);
            const itemType = syntheticType(`steps.${node.id}.output.completed.item`, {
                key: 'string',
                output: childOutput,
            });
            return syntheticType(`steps.${node.id}.output`, {
                completed: `Array<${itemType}>`,
                missingKeys: 'Array<string>',
            });
        }
        if ('repeat' in definition) {
            return syntheticType(`steps.${node.id}.output`, {
                accumulator: requiredRoleType(`steps.${node.id}.output.accumulator`),
                iterations: 'number',
                maxIterationsReached: 'boolean',
            });
        }
        if ('questionSet' in definition) {
            const answerType = syntheticType(`steps.${node.id}.output.answers.item`, {
                answerId: 'string',
                answerOrdinal: 'number',
                responderUserId: 'unknown',
                response: 'WorkflowScriptJsonValue',
                waitRequestId: 'string',
            });
            return syntheticType(`steps.${node.id}.output`, {
                answers: `Array<${answerType}>`,
                questionSetId: 'string',
                questionSetRevision: 'number',
            });
        }
        return outputTypes.get(node.id) ?? 'unknown';
    };

    const conditionalStepIds = new Set<string>();
    for (const node of request.nodes) {
        const definition = node.definition;
        if (
            ('when' in definition && definition.when !== undefined)
            || ('questionSet' in definition && definition.questionSet.when !== undefined)
            || isHandledMutationNode(node)
        ) {
            conditionalStepIds.add(node.id);
        }
        if (!('branch' in definition)) continue;
        for (const target of [
            ...definition.branch.cases.map((branchCase) => branchCase.target),
            ...(definition.branch.default === undefined ? [] : [definition.branch.default]),
        ]) {
            if ('step' in target) conditionalStepIds.add(target.step);
        }
    }

    const stepFields: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const node of [...request.nodes].sort((left, right) => left.id.localeCompare(right.id))) {
        const outputType = conditionalStepIds.has(node.id) ? `(${nodeOutputType(node)}) | null` : nodeOutputType(node);
        const isMutation = node.kind === 'tool'
            && node.toolDescriptor?.effect === 'mutation';
        const executionType = isMutation
            ? syntheticType(`steps.${node.id}.execution`, {
                state: 'string',
                actionRef: 'unknown',
                failure: 'unknown',
                recovery: 'unknown',
            })
            : 'null';
        const outcomeType = syntheticType(`steps.${node.id}.outcome`, {
            output: outputType,
            execution: executionType,
            failure: 'unknown',
        });
        stepFields[node.id] = syntheticType(`steps.${node.id}`, {
            output: outputType,
            execution: executionType,
            sessionRef: 'unknown',
            runtime: syntheticType(`steps.${node.id}.runtime`, WORKFLOW_STEP_RUNTIME_SCRIPT_FIELDS),
            outcome: outcomeType,
            ...(isMutation
                ? {
                    report: syntheticType(
                        `steps.${node.id}.report`,
                        WORKFLOW_MUTATION_REPORT_SCRIPT_FIELDS,
                    ),
                }
                : {}),
        });
    }
    const stepsType = syntheticType('steps', stepFields);
    const runType = syntheticType('run', {
        id: 'string',
        workflowName: 'string',
        startedAt: 'string',
    });

    return createWorkflowScriptTypeEnvironmentDescriptor({
        namedTypes,
        variables: [
            {name: 'accumulator', type: 'unknown'},
            {name: 'context', type: 'unknown'},
            {name: 'index', type: 'number'},
            {name: 'inputs', type: requiredRoleType('inputs')},
            {name: 'item', type: 'unknown'},
            {name: 'iteration', type: 'number'},
            {name: 'run', type: runType},
            {name: 'session', type: 'unknown'},
            {name: 'steps', type: stepsType},
        ],
        contractBindings: contracts.map((contract) => ({
            role: contract.role,
            contractId: contract.contractId,
            schemaDigest: contract.schemaDigest,
            scriptType: contract.scriptType,
            environmentDigest: contract.environmentDigest,
        })),
    });
}

import {Injectable, Logger, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {z} from 'zod';
import {WorkflowValueSchema} from '../features/workflows/engine/common';
import {
    DefaultWorkflowEngineAgentAdapter,
} from '../features/workflows/engine/runtime/adapters';
import type {
    WorkflowEngineAgentAdapterInput,
    WorkflowEngineAgentAdapterResult,
} from '../features/workflows/engine/runtime/runtime-contracts';

const AgentNameSchema = z.string().trim().min(1).max(128)
    .regex(/^[a-z][a-z0-9-]*$/u, 'must be a kebab-case agent name');

/**
 * Structured answers a case scripts for the local agents of one workflow run,
 * keyed by agent name. The value is a workflow value rather than free JSON, so
 * a script can never introduce a payload the engine could not have produced.
 */
export const EvalScriptedAgentOutputsSchema = z
    .record(AgentNameSchema, WorkflowValueSchema)
    .refine((outputs) => Object.keys(outputs).length <= 16, {
        message: 'at most 16 scripted agent outputs are supported',
    });

export type EvalScriptedAgentOutputs = z.infer<typeof EvalScriptedAgentOutputsSchema>;

type ScriptedAnswer = {readonly output: unknown; readonly maxUses: number | null};

type RegisteredScript = {
    readonly outputs: ReadonlyMap<string, ScriptedAnswer>;
    readonly uses: Map<string, number>;
};

/**
 * The scripts of the runs currently in flight, keyed by the eval user the run
 * belongs to. The eval user is minted per trial and every child run of that
 * trial carries it, so one key reaches an agent step at any nesting depth
 * without the runner having to know the run tree.
 */
@Injectable()
export class EvalScriptedAgentRegistry {
    private readonly scripts = new Map<string, RegisteredScript>();

    register(
        userId: string,
        outputs: EvalScriptedAgentOutputs,
        initialOutputs: EvalScriptedAgentOutputs = {},
    ): void {
        EvalScriptedAgentOutputsSchema.parse(outputs);
        EvalScriptedAgentOutputsSchema.parse(initialOutputs);
        if (Object.keys(initialOutputs).some((agent) => agent in outputs)) {
            throw new Error('agentOutputs and initialAgentOutputs must not overlap.');
        }
        if (this.scripts.has(userId)) {
            throw new Error('Scripted outputs are already registered for this eval principal.');
        }
        const entries: Array<readonly [string, ScriptedAnswer]> = [
            ...Object.entries(outputs).map(([agent, output]) => [agent, {output, maxUses: null}] as const),
            ...Object.entries(initialOutputs).map(([agent, output]) => [agent, {output, maxUses: 1}] as const),
        ];
        this.scripts.set(userId, {
            outputs: new Map(entries),
            uses: new Map(entries.map(([agentName]) => [agentName, 0])),
        });
    }

    release(userId: string): void {
        this.scripts.delete(userId);
    }

    /** How often each scripted agent answered, so an unused script fails the trial. */
    uses(userId: string): Record<string, number> {
        return Object.fromEntries(this.scripts.get(userId)?.uses ?? []);
    }

    consume(
        userId: string | null,
        agentName: string,
    ): {readonly output: unknown} | undefined {
        if (userId === null) return undefined;
        const script = this.scripts.get(userId);
        const answer = script?.outputs.get(agentName);
        if (script === undefined || answer === undefined) return undefined;
        const uses = script.uses.get(agentName) ?? 0;
        if (answer.maxUses !== null && uses >= answer.maxUses) return undefined;
        script.uses.set(agentName, uses + 1);
        return {output: answer.output};
    }
}

/**
 * Answers the workflow agent steps a case scripted without reaching a model
 * provider, so a flow whose only non-determinism is one local agent decision
 * can be evaluated offline.
 *
 * The seam is the workflow engine's agent adapter, which is the last thing
 * between an agent step and `AgentService`. It is bound inside
 * `WorkflowEngineRuntimeModule` as `useExisting`, so the token and the class
 * resolve to one singleton and no eval-only provider can override it from
 * another module; the overlay therefore wraps that singleton's `execute` at
 * bootstrap instead of duplicating a production module's provider list, which
 * would silently rot as production gains providers.
 *
 * What the engine does after the adapter returns is unchanged: the step's own
 * `outputSchema` — for an agent step, the agent's declared contract — still
 * validates the scripted value, and its byte and session rules still apply. A
 * scripted answer performs no provider turn, so it reports no continuation and
 * only satisfies a step whose session is disabled.
 */
@Injectable()
export class EvalScriptedAgentAdapter implements OnModuleInit {
    private readonly logger = new Logger(EvalScriptedAgentAdapter.name);

    constructor(
        private readonly moduleRef: ModuleRef,
        private readonly registry: EvalScriptedAgentRegistry,
    ) {}

    onModuleInit(): void {
        const adapter = this.moduleRef.get(DefaultWorkflowEngineAgentAdapter, {strict: false});
        const execute = adapter.execute.bind(adapter);
        const registry = this.registry;
        const logger = this.logger;
        adapter.execute = async function scriptedExecute(
            input: WorkflowEngineAgentAdapterInput,
        ): Promise<WorkflowEngineAgentAdapterResult> {
            const scripted = registry.consume(input.userId, input.agentName);
            if (scripted === undefined) return execute(input);
            logger.log(
                `eval scripted agent="${input.agentName}" step="${input.stepId}" `
                + `run="${input.runId}"`,
            );
            return {output: scripted.output, continuation: {kind: 'none'}};
        };
    }
}

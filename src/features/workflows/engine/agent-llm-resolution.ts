import {z} from 'zod';
import {resolveLlmCandidates} from '../../agent-configs/llm-profiles';
import {
    AGENT_CONFIG_SCHEMA_VERSION,
    AgentConfigSchema,
    AgentRuntimeLimitsSchema,
    AgentRuntimeSchema,
} from '../../agent-configs/schemas/agent-config.schema';
import {
    AgentLlmSelectionSchema,
    type AgentLlmSelection,
} from '../../agent-configs/schemas/agent-llm.schema';
import {
    assertWorkflowLlmAdmissionCandidateSupportsMode,
    WorkflowLlmAdmissionCandidateSchema,
} from '../../agents/llm/contracts/workflow-llm-decision';
import {
    Sha256DigestSchema,
    stableSha256,
    WorkflowLiteralNameSchema,
    WorkflowStepIdSchema,
} from './common';
import {collectWorkflowExpressionSessionSources} from './expression';
import {
    WorkflowLlmCandidateSchema,
    WorkflowLlmSelectionSchema,
    type WorkflowLlmCandidate,
    type WorkflowLlmSelection,
} from './llm-selection';
import {
    WorkflowLocalAgentDefaultsSchema,
    type WorkflowLocalAgentDefaults,
} from './workflow-agent-step-config';

export const WorkflowCatalogAgentConfigSchema = AgentConfigSchema
    .omit({llm: true})
    .extend({llm: AgentLlmSelectionSchema.optional()})
    .strict();

// Derived from AgentRuntimeSchema rather than hand-copied: a field added to the agent runtime
// must not silently be rejected for package-local agents. The only extra rule is workflow-local.
const WorkflowLocalAgentManagedRuntimeSchema = AgentRuntimeSchema
    .superRefine((runtime, context) => {
        if (
            runtime.mounts.length > 0
            && !runtime.mounts.some(({target}) =>
                runtime.cwd === target || runtime.cwd.startsWith(`${target}/`)
            )
        ) {
            context.addIssue({
                code: 'custom',
                path: ['cwd'],
                message: 'managed runtime cwd must be located inside a declared mount',
            });
        }
    });

const WorkflowLocalAgentRuntimeSchema = z.union([
    z.object({
        mode: z.literal('direct'),
        limits: AgentRuntimeLimitsSchema.optional(),
    }).strict(),
    WorkflowLocalAgentManagedRuntimeSchema,
]);

const WorkflowLocalAgentDelegationSchema = z.object({
    delegable: z.literal(false),
}).strict().default({delegable: false});

export const WorkflowLocalAgentDefinitionSchema = AgentConfigSchema
    .omit({
        schemaVersion: true,
        name: true,
        llm: true,
        runtime: true,
        workflowCatalog: true,
    })
    .extend({
        name: WorkflowLiteralNameSchema,
        llm: WorkflowLlmSelectionSchema.optional(),
        runtime: WorkflowLocalAgentRuntimeSchema,
        delegation: WorkflowLocalAgentDelegationSchema,
        defaults: WorkflowLocalAgentDefaultsSchema.optional(),
    })
    .strict();

export const WorkflowLocalAgentPathSchema = z.string()
    .min(1)
    .max(4096)
    .refine((value) => value === value.trim(), 'must not have surrounding whitespace')
    .refine((value) => !value.includes('${'), 'must be a literal path')
    .refine((value) => !value.includes('\0'), 'must not contain NUL')
    .refine((value) => !value.includes('\\'), 'must use portable POSIX separators')
    .refine(
        (value) => !value.startsWith('/') && !/^[A-Za-z]:/u.test(value),
        'must be relative to the workflow directory',
    );

export const WorkflowLocalAgentSourceSchema = z.union([
    WorkflowLocalAgentPathSchema,
    WorkflowLocalAgentDefinitionSchema,
]);

const WorkflowAgentLlmBindingContentSchema = z.object({
    stepId: WorkflowStepIdSchema,
    agentName: WorkflowLiteralNameSchema,
    agentConfigDigest: Sha256DigestSchema,
    candidates: z.array(WorkflowLlmCandidateSchema).min(1).max(16),
}).strict();

export const WorkflowAgentLlmBindingSchema =
    WorkflowAgentLlmBindingContentSchema.extend({
        bindingDigest: Sha256DigestSchema,
    }).strict().superRefine((binding, context) => {
        const expected = stableSha256({
            stepId: binding.stepId,
            agentName: binding.agentName,
            agentConfigDigest: binding.agentConfigDigest,
            candidates: binding.candidates,
        });
        if (binding.bindingDigest !== expected) {
            context.addIssue({
                code: 'custom',
                path: ['bindingDigest'],
                message: 'must match the exact agent and LLM candidate binding',
            });
        }
    });

export type WorkflowCatalogAgentConfig = z.infer<
    typeof WorkflowCatalogAgentConfigSchema
>;
export type WorkflowLocalAgentDefinition = z.infer<
    typeof WorkflowLocalAgentDefinitionSchema
>;
export type WorkflowLocalAgentSource = z.infer<typeof WorkflowLocalAgentSourceSchema>;
export type WorkflowAgentLlmBinding = z.infer<typeof WorkflowAgentLlmBindingSchema>;

export type MaterializedWorkflowLocalAgent = {
    config: WorkflowCatalogAgentConfig;
    llmSelection?: WorkflowLlmSelection;
    defaults?: WorkflowLocalAgentDefaults;
};

export class WorkflowAgentLlmResolutionError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowAgentLlmResolutionError';
    }
}

export function resolveWorkflowAgentLlmBinding(input: {
    stepId: string;
    agentName: string;
    stepSelection?: WorkflowLlmSelection;
    catalogSelection?: WorkflowLlmSelection;
    agentConfig: unknown;
}): WorkflowAgentLlmBinding {
    let agent: WorkflowCatalogAgentConfig;
    try {
        agent = WorkflowCatalogAgentConfigSchema.parse(input.agentConfig);
    } catch (error) {
        throw new WorkflowAgentLlmResolutionError(
            `Agent "${input.agentName}" has an invalid immutable configuration.`,
            error,
        );
    }
    if (agent.name !== input.agentName) {
        throw new WorkflowAgentLlmResolutionError(
            `Agent lookup for "${input.agentName}" returned "${agent.name}".`,
        );
    }
    const candidates = input.stepSelection !== undefined
        ? resolveWorkflowSelection(input.stepSelection, input.stepId)
        : input.catalogSelection !== undefined
            ? resolveWorkflowSelection(input.catalogSelection, input.stepId)
            : resolveAgentSelection(agent.llm, input.stepId, agent.name);
    for (const candidate of candidates) {
        try {
            const admitted = WorkflowLlmAdmissionCandidateSchema.parse(candidate);
            assertWorkflowLlmAdmissionCandidateSupportsMode(
                admitted,
                agent.runtime.mode,
            );
        } catch (error) {
            throw new WorkflowAgentLlmResolutionError(
                `LLM candidate "${candidate.provider}/${candidate.model}" for agent `
                + `"${agent.name}" at step "${input.stepId}" is unsupported in `
                + `"${agent.runtime.mode}" runtime mode.`,
                error,
            );
        }
    }
    const content = WorkflowAgentLlmBindingContentSchema.parse({
        stepId: input.stepId,
        agentName: agent.name,
        agentConfigDigest: stableSha256(agent),
        candidates,
    });
    return WorkflowAgentLlmBindingSchema.parse({
        ...content,
        bindingDigest: stableSha256(content),
    });
}

export type WorkflowForkParityStep = Readonly<{
    stepId: string;
    runtimeMode: string;
    session?: unknown;
}>;

/**
 * Requires every step that forks a session to be routed exactly like the step
 * it forks from.
 *
 * A forked session is not a copy of a transcript, it is the provider's own
 * resumable conversation, so the runtime refuses to open one under a different
 * provider, model or runtime mode. Nothing checked that until the fork
 * executed, which put the failure after the source step had already run and
 * spent its tokens. This moves it to catalog build.
 *
 * Only the ordered `(provider, model)` sequence is compared. Model selection
 * walks the candidates in order against one credential cache shared by the
 * whole launch, so identical sequences resolve identically — including a
 * shared fallback to the second provider. `reasoningEffort` is deliberately
 * not compared: it is absent from session identity, which is what lets a scout
 * orient cheaply for workers that then reason at full depth.
 */
export function assertWorkflowForkAgentParity(input: {
    workflowName: string;
    steps: readonly WorkflowForkParityStep[];
    bindings: readonly WorkflowAgentLlmBinding[];
}): void {
    const bindingByStep = new Map(input.bindings.map((binding) => [binding.stepId, binding]));
    const modeByStep = new Map(input.steps.map((step) => [step.stepId, step.runtimeMode]));
    for (const step of input.steps) {
        const from = forkSessionSource(step.session);
        const binding = bindingByStep.get(step.stepId);
        if (from === null || binding === undefined) continue;
        // Every statically named source has to match: which branch of a
        // conditional actually supplies the session is not knowable here, so
        // any of them must be able to.
        for (const sourceStepId of collectWorkflowExpressionSessionSources(from)) {
            const sourceBinding = bindingByStep.get(sourceStepId);
            // A source that is not an agent step has no session to fork; the
            // expression type checker owns that error and states it better.
            if (sourceBinding === undefined) continue;
            assertForkRouteParity(input.workflowName, sourceBinding, binding);
            assertForkRuntimeModeParity(
                input.workflowName,
                {stepId: sourceStepId, runtimeMode: modeByStep.get(sourceStepId)},
                {stepId: step.stepId, runtimeMode: step.runtimeMode},
            );
        }
    }
}

function forkSessionSource(session: unknown): string | null {
    if (session === null || typeof session !== 'object') return null;
    const {strategy, from} = session as Readonly<{strategy?: unknown; from?: unknown}>;
    return strategy === 'fork' && typeof from === 'string' ? from : null;
}

function modelRoute(binding: WorkflowAgentLlmBinding): string[] {
    return binding.candidates.map((candidate) => `${candidate.provider}/${candidate.model}`);
}

function assertForkRouteParity(
    workflowName: string,
    source: WorkflowAgentLlmBinding,
    fork: WorkflowAgentLlmBinding,
): void {
    const sourceRoute = modelRoute(source);
    const forkRoute = modelRoute(fork);
    const length = Math.max(sourceRoute.length, forkRoute.length);
    for (let index = 0; index < length; index += 1) {
        if (sourceRoute[index] === forkRoute[index]) continue;
        throw new WorkflowAgentLlmResolutionError(
            `Workflow "${workflowName}" step "${fork.stepId}" forks the session of step `
            + `"${source.stepId}", but their model candidates differ at position ${index}: `
            + `"${source.stepId}" resolves ${sourceRoute[index] ?? 'nothing'}, `
            + `"${fork.stepId}" resolves ${forkRoute[index] ?? 'nothing'}. `
            + 'A forked session requires an identical ordered (provider, model) sequence.',
        );
    }
}

function assertForkRuntimeModeParity(
    workflowName: string,
    source: Readonly<{stepId: string; runtimeMode: string | undefined}>,
    fork: Readonly<{stepId: string; runtimeMode: string}>,
): void {
    if (source.runtimeMode === undefined || source.runtimeMode === fork.runtimeMode) return;
    throw new WorkflowAgentLlmResolutionError(
        `Workflow "${workflowName}" step "${fork.stepId}" forks the session of step `
        + `"${source.stepId}", but "${source.stepId}" runs in "${source.runtimeMode}" mode `
        + `and "${fork.stepId}" runs in "${fork.runtimeMode}" mode. `
        + 'A forked session requires the same runtime mode.',
    );
}

export function materializeWorkflowLocalAgentDefinition(
    input: unknown,
): MaterializedWorkflowLocalAgent {
    const definition = WorkflowLocalAgentDefinitionSchema.parse(input);
    const {llm, defaults, ...runtimeDefinition} = definition;
    const config = WorkflowCatalogAgentConfigSchema.parse({
        schemaVersion: AGENT_CONFIG_SCHEMA_VERSION,
        ...runtimeDefinition,
    });
    return {
        config,
        ...(llm === undefined ? {} : {llmSelection: llm}),
        ...(defaults === undefined ? {} : {defaults}),
    };
}

function resolveWorkflowSelection(
    selection: WorkflowLlmSelection,
    stepId: string,
): WorkflowLlmCandidate[] {
    const parsed = WorkflowLlmSelectionSchema.parse(selection);
    if ('provider' in parsed) return [parsed];
    if ('candidates' in parsed) return parsed.candidates;
    const profile = AgentLlmSelectionSchema.safeParse({
        profile: parsed.profile,
        ...('reasoningEffort' in parsed && parsed.reasoningEffort !== undefined
            ? {reasoningEffort: parsed.reasoningEffort}
            : {}),
    });
    if (!profile.success) {
        throw new WorkflowAgentLlmResolutionError(
            `Workflow LLM profile "${parsed.profile}" for step "${stepId}" is not registered.`,
            profile.error,
        );
    }
    return translateAgentSelection(profile.data, stepId, `profile:${parsed.profile}`);
}

function resolveAgentSelection(
    selection: AgentLlmSelection | undefined,
    stepId: string,
    agentName: string,
): WorkflowLlmCandidate[] {
    if (selection === undefined) {
        throw new WorkflowAgentLlmResolutionError(
            `Agent step "${stepId}" and agent "${agentName}" both omit an LLM selection.`,
        );
    }
    return translateAgentSelection(selection, stepId, agentName);
}

function translateAgentSelection(
    selection: AgentLlmSelection,
    stepId: string,
    ownerName: string,
): WorkflowLlmCandidate[] {
    const configured = resolveLlmCandidates(selection);
    if (configured === null || configured.length === 0) {
        throw new WorkflowAgentLlmResolutionError(
            `LLM selection for "${ownerName}" at step "${stepId}" has no candidates.`,
        );
    }
    return configured.map((candidate) => {
        const translated = WorkflowLlmCandidateSchema.safeParse({
            provider: candidate.provider === 'codex' ? 'openai' : 'anthropic',
            model: candidate.model,
            ...(candidate.reasoningEffort === undefined
                ? {}
                : {reasoningEffort: candidate.reasoningEffort}),
        });
        if (translated.success) return translated.data;
        throw new WorkflowAgentLlmResolutionError(
            `LLM candidate for "${ownerName}" at step "${stepId}" cannot be represented `
            + 'by the workflow engine provider contract.',
            translated.error,
        );
    });
}

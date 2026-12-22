import {z} from 'zod';
import {
    AgentLlmCandidateSchema,
    BUILT_IN_LLM_PROFILE_NAMES,
    type AgentLlmCandidate,
    type AgentLlmSelection,
} from './schemas/agent-llm.schema';

export type LlmProfile = {
    candidates: readonly Readonly<AgentLlmCandidate>[];
};

const LlmProfileSchema = z.object({
    candidates: z.array(AgentLlmCandidateSchema).min(1),
}).strict();

const BuiltInLlmProfilesSchema = z.record(z.string().min(1), LlmProfileSchema);

function supportsReasoningEffort(provider: AgentLlmCandidate['provider']): boolean {
    return provider === 'codex';
}

const CORE_PROFILES = {
    nano: {
        candidates: [
            {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-haiku-5-5'},
        ],
    },
    fast: {
        candidates: [
            {provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-haiku-5-5'},
        ],
    },
    balanced: {
        candidates: [
            {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-sonnet-5-5'},
        ],
    },
    smart: {
        candidates: [
            {provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-opus-5-5'},
        ],
    },
    'super-smart': {
        candidates: [
            {provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'medium'},
            {provider: 'claude', model: 'claude-opus-5-5'},
        ],
    },
} satisfies Record<string, LlmProfile>;

export const BUILT_IN_LLM_PROFILES = freezeProfiles(BuiltInLlmProfilesSchema.parse(
    CORE_PROFILES satisfies Record<(typeof BUILT_IN_LLM_PROFILE_NAMES)[number], LlmProfile>,
));

export function resolveLlmCandidates(
    selection: AgentLlmSelection | undefined,
): AgentLlmCandidate[] | null {
    if (selection === undefined) return null;
    const candidates = 'profile' in selection
        ? findLlmProfile(selection.profile)?.candidates
        : selection.candidates;
    if (!candidates) return null;
    // A selection-level effort reaches only the candidates whose provider
    // can carry one. Stamping it on an anthropic candidate produces a value the
    // workflow engine refuses outright, so a profile-wide override would turn
    // every built-in profile unbindable.
    return candidates.map((candidate) => ({
        ...candidate,
        ...(selection.reasoningEffort && supportsReasoningEffort(candidate.provider)
            ? {reasoningEffort: selection.reasoningEffort}
            : {}),
    }));
}

export function listLlmProfileNames(): string[] {
    return [...BUILT_IN_LLM_PROFILE_NAMES].sort();
}

function findLlmProfile(name: string): LlmProfile | undefined {
    return Object.entries(BUILT_IN_LLM_PROFILES)
        .find(([profileName]) => profileName === name)?.[1];
}

function freezeProfiles(
    profiles: Record<string, {candidates: AgentLlmCandidate[]}>,
): Readonly<Record<string, LlmProfile>> {
    return Object.freeze(Object.fromEntries(
        Object.entries(profiles).map(([name, profile]) => [
            name,
            Object.freeze({
                candidates: Object.freeze(
                    profile.candidates.map((candidate) => Object.freeze({...candidate})),
                ),
            }),
        ]),
    ));
}

import {
    defineEntity,
    MEMORY_EMBEDDING_DIMENSIONS,
    MEMORY_EMBEDDING_FIELD,
    z,
} from '@sprout/sdk/package';
import type {SproutEntity} from '@sprout/sdk/package';
import {MemoryKeySchema} from './memory-key';

/**
 * Typed long-term knowledge kinds.
 *
 * Three rules govern every declaration in this file, and each of them is a
 * consequence of how the graph store migrates a populated database.
 *
 * 1. **No `z.enum` for a vocabulary that might grow.** Adding a member to an
 *    enum changes the serialized property type, and a property type change on a
 *    kind that already holds rows is a hard migration failure the store refuses
 *    to apply. Every closed vocabulary here is therefore stored as
 *    `z.string()`, documented in the field description and exported as a
 *    `readonly` array so the service boundary — not the schema — can reject an
 *    unknown value while the schema keeps migrating additively.
 * 2. **Identity fields are required.** A uniqueness constraint treats NULL as a
 *    value, so two rows with a null key collide; an optional identity field
 *    turns a kind into a one-row table.
 * 3. **Memory is a hint, not a mirror.** Nothing here duplicates live state an
 *    authoritative table already owns — a workflow run's status, a schedule's
 *    state, a connection's health. Where a kind genuinely has to carry observed
 *    state it is named `...Raw` and is a *dated observation*: it means nothing
 *    without the `observedAt` it must be written with.
 *
 * Growing this file is additive-safe (new kinds, new optional properties);
 * shrinking it is not. A kind that ever holds a row can never be removed.
 */

export const DECISION_ENTITY_ID = 'sprout://entities/decision';
export const FACT_ENTITY_ID = 'sprout://entities/fact';
export const PREFERENCE_ENTITY_ID = 'sprout://entities/preference';
export const OPERATING_RULE_ENTITY_ID = 'sprout://entities/operating-rule';
export const INCIDENT_ENTITY_ID = 'sprout://entities/incident';
export const GLOSSARY_TERM_ENTITY_ID = 'sprout://entities/glossary-term';
export const EPISODE_ENTITY_ID = 'sprout://entities/episode';
export const RUN_LESSON_ENTITY_ID = 'sprout://entities/run-lesson';
export const WORKFLOW_RECIPE_ENTITY_ID = 'sprout://entities/workflow-recipe';
export const SERVICE_ENTITY_ID = 'sprout://entities/service';
export const ENVIRONMENT_ENTITY_ID = 'sprout://entities/environment';
export const PRINCIPAL_IDENTITY_ENTITY_ID = 'sprout://entities/principal-identity';
export const AUTOMATION_INTENT_ENTITY_ID = 'sprout://entities/automation-intent';
export const CHANNEL_ENTITY_ID = 'sprout://entities/channel';
export const TEAM_ENTITY_ID = 'sprout://entities/team';
export const DERIVATION_ENTITY_ID = 'sprout://entities/derivation';
export const CONVERSATION_SOURCE_ENTITY_ID = 'sprout://entities/conversation-source';
export const MESSAGE_SOURCE_ENTITY_ID = 'sprout://entities/message-source';
export const AGENT_RUN_SOURCE_ENTITY_ID = 'sprout://entities/agent-run-source';
export const EXTERNAL_SOURCE_ENTITY_ID = 'sprout://entities/external-source';

const TagsSchema = z.array(z.string().trim().min(1).max(64)).max(32).default([])
    .describe('Short labels used to group related entries.');

const LinksSchema = z.array(z.string().trim().min(1).max(2_000)).max(32).default([])
    .describe('Documents, dashboards, and boards worth opening for this entry.');

const CONFIRMATION_REQUIRED_REVIEW = Object.freeze({
    automaticFormation: 'confirmation_required' as const,
});

/**
 * The observation mixin every knowledge kind carries.
 *
 * `observedAt` is when the world looked this way, which is not when the row was
 * written — the store already keeps the write time in node metadata. A record
 * whose content can go stale is only interpretable next to the moment it was
 * seen, so anything derived from a dated observation must repeat that moment
 * when it is used in an answer.
 */
export const MEMORY_OBSERVATION_SHAPE = {
    observedAt: z.iso.datetime({offset: true}).optional()
        .describe(
            'RFC 3339 moment this record was observed to be true. Not the write time: '
            + 'it is what makes a fact that can go stale interpretable later.',
        ),
} as const;

export const ConversationSourceSchema = z.object({
    sourceType: z.string().trim().min(1).max(64)
        .describe('Producer namespace, such as slack, telegram, longmemeval, or workflow.'),
    sessionId: z.string().trim().min(1).max(512)
        .describe('Stable producer-issued session identifier.'),
    sessionNumber: z.number().int().positive()
        .describe('One-based session number inside the source conversation.'),
    channelId: z.string().trim().min(1).max(512).optional(),
    threadId: z.string().trim().min(1).max(512).optional(),
    startedAt: z.iso.datetime({offset: true}).optional(),
}).strict();

export const MessageSourceSchema = z.object({
    sourceType: z.string().trim().min(1).max(64),
    sessionId: z.string().trim().min(1).max(512),
    messageId: z.string().trim().min(1).max(512),
    sessionNumber: z.number().int().positive(),
    messageNumber: z.number().int().positive(),
    role: z.string().trim().min(1).max(32),
    observedAt: z.iso.datetime({offset: true}).optional(),
    contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
}).strict();

export const AgentRunSourceSchema = z.object({
    runId: z.string().trim().min(1).max(256),
    agentName: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(256).optional(),
    continuationId: z.string().trim().min(1).max(512).optional(),
}).strict();

export const ExternalSourceSchema = z.object({
    kind: z.string().trim().min(1).max(64),
    locator: z.string().trim().min(1).max(2_000),
    externalId: z.string().trim().min(1).max(512).optional(),
    label: z.string().trim().min(1).max(500).optional(),
}).strict();

/** `observedAt` for the kinds whose `...Raw` state is meaningless without it. */
const RequiredObservedAtSchema = z.iso.datetime({offset: true})
    .describe(
        'RFC 3339 moment the observed fields on this record — the "...Raw" state above all — '
        + 'were seen to be true. Required here: a status without a time is not a fact.',
    );

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const PREFERENCE_CATEGORIES = [
    'communication',
    'tooling',
    'process',
    'formatting',
    'language',
    'scheduling',
    'other',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const PREFERENCE_STRENGTHS = ['must', 'prefer', 'avoid', 'never'] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const OPERATING_RULE_SEVERITIES = [
    'advisory',
    'recommended',
    'required',
    'blocking',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const INCIDENT_SEVERITIES = ['low', 'moderate', 'high', 'critical'] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const INCIDENT_STATUSES = [
    'detected',
    'investigating',
    'mitigated',
    'resolved',
    'closed',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const SERVICE_KINDS = [
    'api',
    'worker',
    'frontend',
    'database',
    'queue',
    'scheduled-job',
    'third-party',
    'other',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const ENVIRONMENT_TIERS = [
    'production',
    'staging',
    'testing',
    'development',
    'local',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const IDENTITY_PLATFORMS = [
    'sprout',
    'slack',
    'telegram',
    'jira',
    'confluence',
    'github',
    'gitlab',
    'grafana',
    'email',
    'other',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const CHANNEL_PLATFORMS = [
    'slack',
    'telegram',
    'jira',
    'confluence',
    'email',
    'other',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const AUTOMATION_MECHANISMS = [
    'schedule',
    'trigger',
    'webhook',
    'workflow',
    'manual-runbook',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const AUTOMATION_STATUSES = ['proposed', 'active', 'paused', 'retired'] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const DERIVATION_METHODS = [
    'formation_curator',
    'trigger_ingest',
    'workflow_listener',
    'retention_consolidation',
    'manual',
] as const;

function vocabulary(values: readonly string[]): string {
    return values.join(' | ');
}

const ENGINE_OWNED_MODEL = {visibility: 'hidden', write: 'denied'} as const;
const PROTECTED_RETENTION = {quarantine: 'protected'} as const;

/**
 * A choice the team made and now works by. Its rationale matters as much as the
 * choice: a decision whose reasons are lost cannot be revisited honestly.
 * A decision is never edited into a new one — it is replaced through
 * `supersedes`, so the record of what was believed at the time survives.
 */
export const DecisionSchema = z.object({
    statement: z.string().trim().min(1).max(8_000)
        .describe('What was decided, stated so it stands on its own without the conversation.'),
    rationale: z.string().trim().min(1).max(8_000).optional()
        .describe('Why this was chosen, including the constraints that forced it.'),
    alternatives: z.array(z.string().trim().min(1).max(500)).max(16).default([])
        .describe('Options that were considered and not taken.'),
    decidedAt: z.iso.datetime({offset: true}).optional()
        .describe('RFC 3339 moment the decision was actually made.'),
    decidedBy: z.string().trim().min(1).max(200).optional()
        .describe('Who made the call: a person, a team, or a meeting, in free form.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Decision = z.infer<typeof DecisionSchema>;

/**
 * One atomic assertion that is worth recalling but is neither a named object nor
 * a completed event. Facts are immutable claims: a correction creates a new
 * entry and links it with `supersedes` or `contradicts` instead of guessing a
 * semantic storage key that two independent observations would spell alike.
 */
export const FactSchema = z.object({
    statement: z.string().trim().min(1).max(8_000)
        .describe('One self-contained fact with pronouns resolved and relevant dates explicit.'),
    validAt: z.iso.datetime({offset: true}).optional()
        .describe(
            'RFC 3339 moment the fact is about, such as the date of a scheduled event. '
            + 'Omit when the statement is not tied to one moment.',
        ),
    relativeAnchor: z.string().trim().min(1).max(500).optional()
        .describe(
            'Unresolved calendar anchor stated by the source, such as "next sprint". '
            + 'Use this instead of inventing an RFC 3339 instant when no authoritative '
            + 'calendar mapping is available.',
        ),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict().superRefine((fact, context) => {
    if (fact.validAt === undefined || fact.relativeAnchor === undefined) return;
    context.addIssue({
        code: 'custom',
        path: ['relativeAnchor'],
        message: 'A fact cannot have both a resolved validAt and an unresolved relativeAnchor.',
    });
});

export type Fact = z.infer<typeof FactSchema>;

/**
 * A standing preference of a person or a team about how work should be done.
 * Distinct from `OperatingRule`: a preference expresses what someone wants, a
 * rule expresses what the team is held to. The team graph is only the storage
 * boundary; who holds the preference is represented by an `about` or
 * `appliesTo` relation to a concrete Person, PrincipalIdentity, or Team.
 */
export const PreferenceSchema = z.object({
    statement: z.string().trim().min(1).max(4_000)
        .describe(
            'The preference in full, with pronouns resolved so it is readable years later.',
        ),
    category: z.string().trim().min(1).max(64)
        .describe(`What the preference is about. Closed vocabulary: ${vocabulary(PREFERENCE_CATEGORIES)}.`),
    strength: z.string().trim().min(1).max(32).optional()
        .describe(
            'How binding the preference is. Closed vocabulary: '
            + `${vocabulary(PREFERENCE_STRENGTHS)}.`,
        ),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Preference = z.infer<typeof PreferenceSchema>;

/**
 * A convention the team is held to: a review rule, a naming rule, a deployment
 * gate. Written once and superseded rather than mutated, so an answer can cite
 * the rule that was in force at the time.
 */
export const OperatingRuleSchema = z.object({
    statement: z.string().trim().min(1).max(8_000)
        .describe('The rule as it must be followed, phrased as an instruction.'),
    rationale: z.string().trim().min(1).max(4_000).optional()
        .describe('Why the rule exists, so it can be challenged on its merits.'),
    severity: z.string().trim().min(1).max(32).optional()
        .describe(
            'How strongly the rule binds. Closed vocabulary: '
            + `${vocabulary(OPERATING_RULE_SEVERITIES)}.`,
        ),
    effectiveFrom: z.iso.datetime({offset: true}).optional()
        .describe('RFC 3339 moment the rule started to apply, when it was announced with a date.'),
    exceptions: z.array(z.string().trim().min(1).max(500)).max(16).default([])
        .describe('Situations the rule explicitly does not cover.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type OperatingRule = z.infer<typeof OperatingRuleSchema>;

/**
 * Something that broke and what it cost. The lifecycle of the incident lives in
 * whatever tracker owns it; what is remembered here is the narrative, plus a
 * dated observation of where it stood when it was last looked at.
 */
export const IncidentSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this incident, usually derived from its title or ticket id.'),
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the incident in search results.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('What happened, what was affected, and what was done about it.'),
    severity: z.string().trim().min(1).max(32).optional()
        .describe(
            `How bad it was. Closed vocabulary: ${vocabulary(INCIDENT_SEVERITIES)}.`,
        ),
    statusRaw: z.string().trim().min(1).max(32).optional()
        .describe(
            'Where the incident stood **as of `observedAt`**, verbatim from whoever reported it. '
            + 'Not authoritative and never to be quoted without its `observedAt`; the tracker '
            + `owns the real state. Closed vocabulary: ${vocabulary(INCIDENT_STATUSES)}.`,
        ),
    impact: z.string().trim().min(1).max(4_000).optional()
        .describe('Who or what was hurt, and how much.'),
    detectedAt: z.iso.datetime({offset: true}).optional()
        .describe('RFC 3339 moment the incident was first noticed.'),
    resolvedAt: z.iso.datetime({offset: true}).optional()
        .describe('RFC 3339 moment service was restored, when that has happened.'),
    ticketRef: z.string().trim().min(1).max(256).optional()
        .describe('Opaque pointer to the tracker item that owns this incident.'),
    tags: TagsSchema,
    observedAt: RequiredObservedAtSchema,
}).strict();

export type Incident = z.infer<typeof IncidentSchema>;

/**
 * A word the team uses in a specific sense: an internal acronym, a product
 * name, a term of art. Exists so a query written in the team's own language
 * lands somewhere, and so an ambiguous term can be disambiguated deliberately.
 */
export const GlossaryTermSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this term, usually the normalized term itself.'),
    term: z.string().trim().min(1).max(200)
        .describe('The word or phrase as the team writes it.'),
    definition: z.string().trim().min(1).max(4_000)
        .describe('What it means here, in the sense this team uses.'),
    aliases: z.array(z.string().trim().min(1).max(120)).max(16).default([])
        .describe('Spellings, acronyms, and translations, so a search finds the term either way.'),
    disambiguation: z.string().trim().min(1).max(2_000).optional()
        .describe('How to tell this term apart from a similar one that means something else.'),
    domain: z.string().trim().min(1).max(120).optional()
        .describe('The area the term belongs to, in free form: a product, a system, a discipline.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type GlossaryTerm = z.infer<typeof GlossaryTermSchema>;

/**
 * A concrete occurrence or recurring schedule: a conversation, a meeting, a
 * run, a deploy, or a repeated calendar event. Episodes are the premises
 * knowledge is derived from — they are what `derivedFrom` and `premiseOf`
 * point at, and what makes a derived fact auditable back to its origin.
 */
export const EpisodeSchema = z.object({
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the episode in search results.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('What happened, compressed to what is worth remembering.'),
    occurredAt: z.iso.datetime({offset: true}).optional()
        .describe(
            'Best supported RFC 3339 ordering instant for the episode. For an imprecise '
            + 'source date use a representative instant and describe its precision below. '
            + 'Omit for a recurring schedule or when a one-off occurrence has only an '
            + 'unresolved human time expression.',
        ),
    timePrecision: z.string().trim().min(1).max(32).optional()
        .describe(
            'Precision of occurredAt. Allowed only for one occurrence. '
            + 'Closed vocabulary: exact | day | month | approximate.',
        ),
    timeDescription: z.string().trim().min(1).max(200).optional()
        .describe(
            'Original human time expression for one occurrence. It may accompany an imprecise '
            + 'occurredAt or stand alone when resolving an absolute instant is unsupported.',
        ),
    recurrence: z.string().trim().min(1).max(500).optional()
        .describe(
            'Recurring schedule exactly as supported by the source, including timezone when known. '
            + 'A recurring event stays one Episode; do not invent a single occurrence date.',
        ),
    participants: z.array(z.string().trim().min(1).max(200)).max(32).default([])
        .describe('Who took part, by name or handle.'),
    channelRef: z.string().trim().min(1).max(256).optional()
        .describe('Opaque pointer to where it happened: a channel id, a thread, a meeting link.'),
    runId: z.string().trim().min(1).max(256).optional()
        .describe('Sprout run id, when the episode is an agent or workflow run.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict().superRefine((episode, context) => {
    if (episode.recurrence !== undefined) {
        if (
            episode.occurredAt !== undefined
            || episode.timePrecision !== undefined
            || episode.timeDescription !== undefined
        ) {
            context.addIssue({
                code: 'custom',
                path: ['recurrence'],
                message: 'A recurring episode cannot carry occurrence-only time metadata.',
            });
        }
        return;
    }
    if (episode.occurredAt === undefined && episode.timePrecision !== undefined) {
        context.addIssue({
            code: 'custom',
            path: ['timePrecision'],
            message: 'timePrecision requires a resolved occurredAt.',
        });
    }
    if (episode.occurredAt !== undefined || episode.timeDescription !== undefined) return;
    context.addIssue({
        code: 'custom',
        path: ['occurredAt'],
        message: 'A one-off episode requires occurredAt or an unresolved timeDescription.',
    });
});

export type Episode = z.infer<typeof EpisodeSchema>;

/**
 * A transferable lesson from a run: what went wrong or right, and what to do
 * differently next time. Deliberately holds no run status — run history is the
 * authority on how a run ended, and `runIds` is only a pointer back to it.
 */
export const RunLessonSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this lesson, usually derived from its title.'),
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the lesson in search results.'),
    lesson: z.string().trim().min(1).max(8_000)
        .describe('What was learned, phrased so it is useful before the same situation recurs.'),
    trigger: z.string().trim().min(1).max(2_000).optional()
        .describe('The situation in which this lesson applies, so it can be recalled in time.'),
    recommendation: z.string().trim().min(1).max(4_000).optional()
        .describe('What to do instead, concretely.'),
    workflowName: z.string().trim().min(1).max(200).optional()
        .describe('Workflow the lesson came from, when it came from one.'),
    runIds: z.array(z.string().trim().min(1).max(256)).max(16).default([])
        .describe(
            'Run ids this lesson was drawn from. A pointer only: run history owns how they ended.',
        ),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type RunLesson = z.infer<typeof RunLessonSchema>;

/**
 * A known-good way to get something done with the tools at hand. The workflow
 * catalog owns what a workflow *is*; this owns the accumulated knowledge of how
 * the team actually uses it, including what to avoid.
 */
export const WorkflowRecipeSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this recipe, usually derived from its goal.'),
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the recipe in search results.'),
    goal: z.string().trim().min(1).max(2_000)
        .describe('What the recipe achieves, so a search by intent finds it.'),
    steps: z.array(z.string().trim().min(1).max(1_000)).max(32).default([])
        .describe('The ordered steps, each a single action.'),
    workflowName: z.string().trim().min(1).max(200).optional()
        .describe('Workflow this recipe drives, when it drives one. The catalog owns its contract.'),
    inputsNote: z.string().trim().min(1).max(4_000).optional()
        .describe('What to pass and where those values come from in practice.'),
    caveats: z.string().trim().min(1).max(4_000).optional()
        .describe('What goes wrong, and the conditions under which the recipe does not apply.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type WorkflowRecipe = z.infer<typeof WorkflowRecipeSchema>;

/**
 * A deployed system the team talks about by name. Holds orientation, not
 * health: liveness and deployment state belong to monitoring, and a remembered
 * copy of them would be wrong within the hour.
 */
export const ServiceSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this service, usually derived from its name.'),
    name: z.string().trim().min(1).max(200)
        .describe('The name the team uses for this service.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('What it does and why it exists, in a paragraph or two.'),
    serviceKind: z.string().trim().min(1).max(64).optional()
        .describe(`What sort of thing it is. Closed vocabulary: ${vocabulary(SERVICE_KINDS)}.`),
    repositories: z.array(z.string().trim().min(1).max(512)).max(32).default([])
        .describe('Repository paths or URLs that hold the service code.'),
    links: LinksSchema,
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Service = z.infer<typeof ServiceSchema>;

/**
 * A named place things run: production, staging, a shared dev stack. Never a
 * carrier of credentials — `accessNote` says how to get access, not what the
 * secret is.
 */
export const EnvironmentSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this environment, usually derived from its name.'),
    name: z.string().trim().min(1).max(200)
        .describe('The name the team uses for this environment.'),
    summary: z.string().trim().min(1).max(4_000)
        .describe('What runs here and what the environment is for.'),
    tier: z.string().trim().min(1).max(32).optional()
        .describe(
            `How production-like it is. Closed vocabulary: ${vocabulary(ENVIRONMENT_TIERS)}.`,
        ),
    accessNote: z.string().trim().min(1).max(2_000).optional()
        .describe(
            'How access is obtained: whom to ask, which group grants it. Never a credential, '
            + 'token, or password — memory is not a secret store.',
        ),
    links: LinksSchema,
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Environment = z.infer<typeof EnvironmentSchema>;

/**
 * One account a person holds on one platform. Kept separate from `Person`
 * because a person has many identities and each of them is what an incoming
 * message actually carries; `aliasOf` ties an identity back to the person.
 *
 * Its identity is the (`platform`, `externalId`) pair rather than a slug: that
 * pair is the real natural key, and deriving a slug from it would only add a
 * second spelling of the same fact.
 */
export const PrincipalIdentitySchema = z.object({
    platform: z.string().trim().min(1).max(64)
        .describe(
            `Which system the account lives in. Closed vocabulary: ${vocabulary(IDENTITY_PLATFORMS)}.`,
        ),
    externalId: z.string().trim().min(1).max(256)
        .describe('The account id as that platform issues it, verbatim.'),
    displayName: z.string().trim().min(1).max(200)
        .describe('How the account shows up to other people there.'),
    handle: z.string().trim().min(1).max(200).optional()
        .describe('The @-handle or login, when the platform has one distinct from the name.'),
    notes: z.string().trim().min(1).max(2_000).optional()
        .describe('What is worth knowing about this account specifically, such as it being a bot.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type PrincipalIdentity = z.infer<typeof PrincipalIdentitySchema>;

/**
 * A standing intent that something happen without being asked each time. The
 * scheduler and the trigger registry own whether the automation is actually
 * armed; what is remembered here is the intent behind it, plus a dated
 * observation of the state someone reported.
 */
export const AutomationIntentSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this intent, usually derived from its title.'),
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the intent in search results.'),
    intent: z.string().trim().min(1).max(4_000)
        .describe('What should happen automatically, and why it is worth automating.'),
    mechanism: z.string().trim().min(1).max(64).optional()
        .describe(
            'How it is meant to be carried out. Closed vocabulary: '
            + `${vocabulary(AUTOMATION_MECHANISMS)}.`,
        ),
    targetRef: z.string().trim().min(1).max(256).optional()
        .describe('Opaque pointer to the schedule, trigger, or workflow that implements it.'),
    statusRaw: z.string().trim().min(1).max(32).optional()
        .describe(
            'Where the automation stood **as of `observedAt`**, as reported. Not authoritative: '
            + 'the scheduler and trigger registry own the real state, and this must never be '
            + `quoted without its \`observedAt\`. Closed vocabulary: ${vocabulary(AUTOMATION_STATUSES)}.`,
        ),
    tags: TagsSchema,
    observedAt: RequiredObservedAtSchema,
}).strict();

export type AutomationIntent = z.infer<typeof AutomationIntentSchema>;

/**
 * A place where work is discussed. Remembered so an agent knows where a topic
 * belongs and who is likely to be reading, not so it can reconstruct history.
 */
export const ChannelSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this channel, usually derived from its name.'),
    platform: z.string().trim().min(1).max(64)
        .describe(
            `Which system hosts the channel. Closed vocabulary: ${vocabulary(CHANNEL_PLATFORMS)}.`,
        ),
    name: z.string().trim().min(1).max(200)
        .describe('The channel name as people refer to it.'),
    purpose: z.string().trim().min(1).max(2_000)
        .describe('What belongs in this channel and what does not.'),
    externalId: z.string().trim().min(1).max(256).optional()
        .describe('The channel id as the platform issues it, verbatim.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Channel = z.infer<typeof ChannelSchema>;

/**
 * A group of people who own work together. The platform's own team record is
 * the authority on membership; this is the orientation record — what the team
 * is responsible for and how to approach it.
 */
export const TeamSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this team, usually derived from its name.'),
    name: z.string().trim().min(1).max(200)
        .describe('The name the organization uses for this team.'),
    summary: z.string().trim().min(1).max(4_000)
        .describe('What the team owns and what to know before bringing them something.'),
    links: LinksSchema,
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Team = z.infer<typeof TeamSchema>;

/**
 * One act of inference: a curator pass, a trigger ingest, a consolidation
 * sweep. It is the middle term of the provenance triple — an `Episode` is a
 * `premiseOf` a `Derivation`, and the `Derivation` `derives` each fact it
 * published. Without it, retracting a source could only guess at what it
 * supported.
 */
export const DerivationSchema = z.object({
    key: MemoryKeySchema
        .describe(
            'Stable slug for this derivation. For formation it is the job id, which makes a '
            + 'retried publication idempotent.',
        ),
    method: z.string().trim().min(1).max(64)
        .describe(
            `How the inference was made. Closed vocabulary: ${vocabulary(DERIVATION_METHODS)}.`,
        ),
    summary: z.string().trim().min(1).max(4_000)
        .describe('What was derived and on what basis, in enough detail to audit it.'),
    derivedAt: z.iso.datetime({offset: true})
        .describe('RFC 3339 moment the inference ran.'),
    agentName: z.string().trim().min(1).max(200).optional()
        .describe('Agent that performed the inference, when one did.'),
    modelRef: z.string().trim().min(1).max(256).optional()
        .describe('Provider and model pinned for this inference, so a later change is visible.'),
    runId: z.string().trim().min(1).max(256).optional()
        .describe('Sprout run id the inference belongs to.'),
    jobId: z.string().trim().min(1).max(256).optional()
        .describe('Formation job id, when the inference came from the formation queue.'),
    tags: TagsSchema,
    ...MEMORY_OBSERVATION_SHAPE,
}).strict();

export type Derivation = z.infer<typeof DerivationSchema>;

export const KNOWLEDGE_ENTITIES: readonly SproutEntity[] = Object.freeze([
    defineEntity({
        id: CONVERSATION_SOURCE_ENTITY_ID,
        name: 'ConversationSource',
        description: 'Engine-owned address of one source conversation session.',
        schema: ConversationSourceSchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['sourceType', 'sessionId'],
    }),
    defineEntity({
        id: MESSAGE_SOURCE_ENTITY_ID,
        name: 'MessageSource',
        description: 'Engine-owned address and immutable digest of one source message.',
        schema: MessageSourceSchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['sourceType', 'sessionId', 'messageId'],
    }),
    defineEntity({
        id: AGENT_RUN_SOURCE_ENTITY_ID,
        name: 'AgentRunSource',
        description: 'Engine-owned address of one Sprout agent run.',
        schema: AgentRunSourceSchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['runId'],
    }),
    defineEntity({
        id: EXTERNAL_SOURCE_ENTITY_ID,
        name: 'ExternalSource',
        description: 'A URL or opaque external locator used as evidence.',
        schema: ExternalSourceSchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['kind', 'locator'],
    }),
    defineEntity({
        id: AUTOMATION_INTENT_ENTITY_ID,
        name: 'AutomationIntent',
        memoryGuidance: {
            write: ['Store a durable requested automation and the object it concerns; a remembered intent grants no execution authority.'],
            recall: ['Re-check the current automation state before acting.'],
            update: ['Distinguish a changed intent from a dated observation of scheduling state.'],
        },
        description:
            'A standing intent that something happen without being asked, plus a dated '
            + 'observation of the state someone reported for it.',
        schema: AutomationIntentSchema,
        searchable: ['title', 'intent'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'intent'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: CHANNEL_ENTITY_ID,
        name: 'Channel',
        memoryGuidance: {
            write: ['Store the exact named discussion channel and its purpose; do not store access credentials.'],
            recall: ['Use only the channel explicitly selected in the current task.'],
            update: ['Preserve channel identity and update purpose from an attributable source.'],
        },
        contextSubject: {fields: ['name', 'key']},
        description: 'A place where work is discussed, and what belongs in it.',
        schema: ChannelSchema,
        searchable: ['name', 'purpose'],
        preview: {title: {kind: 'field', field: 'name'}, summaryField: 'purpose'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: DECISION_ENTITY_ID,
        name: 'Decision',
        memoryGuidance: {
            write: ['Resolve the object decided about as subject; use team only for a team-wide choice. Preserve rationale and alternatives.'],
            recall: ['Check subject, decision date and any superseding decision before applying it.'],
            update: ['Revise the same decision slot with changed or wrong semantics; retain its evidence.'],
        },
        description: 'A choice the team made, with the reasoning that produced it.',
        schema: DecisionSchema,
        searchable: ['statement'],
        preview: {title: {kind: 'claim'}, summaryField: 'statement'},
        claim: {effectiveAtField: 'decidedAt'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        retention: PROTECTED_RETENTION,
    }),
    defineEntity({
        id: FACT_ENTITY_ID,
        name: 'Fact',
        memoryGuidance: {
            write: [
                'Store one atomic assertion with its exact subject and supporting source; use Episode for a concrete occurrence.',
                'validAt and relativeAnchor are mutually exclusive.',
                'For a team task status, use the exact known Task node or candidateRef to a supported Task created in the same batch as subject. The reporting observer belongs in evidenceRefs, not in the claim subject. If neither Task reference is available, use team only for an actual team task and preserve its exact identifier in a stable attribute such as task-status:ISSUE-123. Keep that attribute when status changes and use different attributes for different tasks. Never invent a Fact node, entity ID or object reference to represent a task.',
            ],
            recall: ['Distinguish live observations, historical facts and recalled statements.'],
            update: ['Correct the same subject and attribute; preserve semantic time and source attribution.'],
        },
        description:
            'One atomic self-contained assertion worth recalling that is neither a named object '
            + 'nor a concrete completed action or event.',
        schema: FactSchema,
        searchable: ['statement'],
        preview: {title: {kind: 'claim'}, summaryField: 'statement'},
        claim: {effectiveAtField: 'validAt'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    }),
    defineEntity({
        id: DERIVATION_ENTITY_ID,
        name: 'Derivation',
        description:
            'One act of inference that produced remembered facts, kept so a retracted source '
            + 'can be traced to everything it supported.',
        schema: DerivationSchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['key'],
    }),
    defineEntity({
        id: ENVIRONMENT_ENTITY_ID,
        name: 'Environment',
        memoryGuidance: {
            write: ['Store an exact named runtime environment and link what runs there; deployment health is only a dated observation.'],
            recall: ['Resolve environment together with its service; do not confuse equally named stages.'],
            update: ['Keep identity stable and refresh access or runtime facts only from current evidence.'],
        },
        contextSubject: {fields: ['name', 'key']},
        description: 'A named place things run, such as production or staging.',
        schema: EnvironmentSchema,
        searchable: ['name', 'summary'],
        preview: {title: {kind: 'field', field: 'name'}, summaryField: 'summary'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: EPISODE_ENTITY_ID,
        name: 'Episode',
        memoryGuidance: {
            write: [
                'Store one concrete occurrence or recurrence. Keep participants and temporal uncertainty; an intended future result is not a completed event.',
                'Use one temporal mode: resolved occurrence with occurredAt, unresolved occurrence with timeDescription only, or recurrence only; timePrecision requires occurredAt.',
            ],
            recall: ['Use occurredAt or unresolved timeDescription, never observation time as event time.'],
            update: ['Correct the same occurrence; keep distinct events separate and retain original temporal evidence.'],
        },
        description:
            'A concrete completed action or event, or a recurring schedule. For a one-off, '
            + 'occurredAt is the action time, not a later stay, delivery, or occasion; when an '
            + 'absolute instant is unsupported, timeDescription preserves the source wording.',
        schema: EpisodeSchema,
        searchable: ['title', 'summary'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'summary'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    }),
    defineEntity({
        id: GLOSSARY_TERM_ENTITY_ID,
        name: 'GlossaryTerm',
        memoryGuidance: {
            write: ['Store the term in its documented domain; link the applicable object when its meaning is local.'],
            recall: ['Check the defining domain before reusing a term in another context.'],
            update: ['Preserve the stable key and cite the source of a changed definition.'],
        },
        description: 'A word the team uses in a specific sense, with its definition.',
        schema: GlossaryTermSchema,
        searchable: ['term', 'definition'],
        preview: {title: {kind: 'field', field: 'term'}, summaryField: 'definition'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: INCIDENT_ENTITY_ID,
        name: 'Incident',
        memoryGuidance: {
            write: ['Record one incident, affected objects and dated impact; distinguish verified causes from hypotheses.'],
            recall: ['Check observation time and current incident status before reporting recovery.'],
            update: ['Update the same incident with attributable findings; do not erase disproved hypotheses from history.'],
        },
        description:
            'Something that broke, what it cost, and a dated observation of where it stood.',
        schema: IncidentSchema,
        searchable: ['title', 'summary'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'summary'},
        identity: ['key'],
    }),
    defineEntity({
        id: OPERATING_RULE_ENTITY_ID,
        name: 'OperatingRule',
        memoryGuidance: {
            write: ['Set subject to the concrete object governed, including an existing or same-batch Service. Use team only for a genuinely team-wide rule; a service name in prose is not a graph scope. Additional restrictions belong in appliesTo. Cite the source that states the rule.'],
            recall: ['Apply only an active rule whose subject and appliesTo match the current task; never transfer a service rule to another service.'],
            update: ['Correct scope through subject or validated relations with history; preserve the original evidence and do not generalize a past approval.'],
        },
        description: 'A convention the team is held to, with the reasoning behind it.',
        schema: OperatingRuleSchema,
        searchable: ['statement'],
        preview: {title: {kind: 'claim'}, summaryField: 'statement'},
        claim: {effectiveAtField: 'effectiveFrom'},
        review: CONFIRMATION_REQUIRED_REVIEW,
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        retention: PROTECTED_RETENTION,
    }),
    defineEntity({
        id: PREFERENCE_ENTITY_ID,
        name: 'Preference',
        memoryGuidance: {
            write: ['The holder is the subject. Preserve each named applicability restriction with appliesTo and a distinct attribute; do not promote a personal preference to team policy.'],
            recall: ['Check both the holder and applicability before using the preference.'],
            update: ['Correct only the same holder and scope; keep the authorship and strength of the preference.'],
        },
        description: 'A standing preference of a person or a team about how work should be done.',
        schema: PreferenceSchema,
        searchable: ['statement'],
        preview: {title: {kind: 'claim'}, summaryField: 'statement'},
        claim: {},
        review: {...CONFIRMATION_REQUIRED_REVIEW, selfAuthoredSubject: 'active'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        retention: PROTECTED_RETENTION,
    }),
    defineEntity({
        id: PRINCIPAL_IDENTITY_ENTITY_ID,
        name: 'PrincipalIdentity',
        description: 'One account a person holds on one platform.',
        schema: PrincipalIdentitySchema,
        retention: PROTECTED_RETENTION,
        model: ENGINE_OWNED_MODEL,
        identity: ['platform', 'externalId'],
    }),
    defineEntity({
        id: RUN_LESSON_ENTITY_ID,
        name: 'RunLesson',
        memoryGuidance: {
            write: ['Remember a transferable lesson with the exact run evidence and applicable objects, not a mutable run status.'],
            recall: ['Check the original failure and applicability before reusing the lesson.'],
            update: ['Revise only when new evidence changes the lesson; retain the original run provenance.'],
        },
        description:
            'A transferable lesson drawn from one or more runs. Holds no run status: run '
            + 'history owns how a run ended.',
        schema: RunLessonSchema,
        searchable: ['title', 'lesson'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'lesson'},
        identity: ['key'],
    }),
    defineEntity({
        id: SERVICE_ENTITY_ID,
        name: 'Service',
        memoryGuidance: {
            write: [
                'Reuse the exact service key. Link the service to its repository and research evidence with declared relations; repository text alone is not a graph link. Keep unsupported runtime or deployment type unknown.',
                'In explicit memory_remember, cite supporting handles from memory_recall.contract.evidenceSources in candidate.evidenceRefs. File paths, data.evidence and repository links do not create engine evidencedBy edges. Never invent handles.',
            ],
            recall: ['Resolve the exact service before applying rules; architecture is an observation at the researched revision, not live health.'],
            update: [
                'Keep identity stable; changed architecture needs evidence for the new content, including repository revision and research source. Old rule comments do not support a new architecture summary.',
                'Updating repositories text does not repair graph links. When repository ownership is supported, verify the declared relation to that exact repository even for existing cards. Preserve the inspection time in data.observedAt and intent.observedAt; use separate explicit writes for different observation times.',
                'In explicit memory_correct, cite handles supporting the corrected content from memory_recall.contract.evidenceSources in evidenceRefs. File evidence and repository links do not replace engine evidencedBy edges. Never invent handles.',
            ],
        },
        contextSubject: {fields: ['name', 'key', 'repositories'], labels: ['service', 'сервис', 'сервиса', 'сервисе']},
        description: 'A deployed system the team talks about by name.',
        schema: ServiceSchema,
        searchable: ['name', 'summary'],
        preview: {title: {kind: 'field', field: 'name'}, summaryField: 'summary'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: TEAM_ENTITY_ID,
        name: 'Team',
        memoryGuidance: {
            write: ['Represent a concrete group and its attributable membership; the canonical team root is engine-owned.'],
            recall: ['Team access does not make every remembered assertion apply to all team work.'],
            update: ['Do not rename or replace the canonical team identity through an ordinary memory write.'],
        },
        description: 'A group of people who own work together.',
        schema: TeamSchema,
        searchable: ['name', 'summary'],
        preview: {title: {kind: 'field', field: 'name'}, summaryField: 'summary'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
    defineEntity({
        id: WORKFLOW_RECIPE_ENTITY_ID,
        name: 'WorkflowRecipe',
        memoryGuidance: {
            write: ['Store a reusable procedure with its goal, prerequisites and applicability; a recipe is not authorization to execute it.'],
            recall: ['Check applicability and current tool contracts before using the recipe.'],
            update: ['Revise from a verified execution or explicit correction, preserving prior instructions as history.'],
        },
        description: 'A known-good way to get something done with the tools at hand.',
        schema: WorkflowRecipeSchema,
        searchable: ['title', 'goal'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'goal'},
        retention: PROTECTED_RETENTION,
        identity: ['key'],
    }),
]);

import {defineRelation, z} from '@sprout/sdk/package';
import type {SproutRelation} from '@sprout/sdk/package';

/**
 * Relations between the typed knowledge kinds.
 *
 * **Two clocks.** Every relation here carries an asserted window in its
 * payload — `validFrom`, `validUntil`, `status`. That window is a claim about
 * the world: when the link was true, and whether the claim still stands. It is
 * *not* the storage validity the graph store keeps on the edge row itself,
 * which records when Sprout believed the link and is what invalidation moves.
 * The two diverge routinely: a rule that stopped applying last quarter is
 * asserted until that date while its row stays live so the history remains
 * readable, and a link written by mistake is invalidated in storage while its
 * asserted window never changes.
 *
 * As in the entity file, no vocabulary is declared with `z.enum`: adding a
 * member later would change a property type on a populated kind, which the
 * store refuses to migrate. `status` is a string with a documented vocabulary.
 */

export const SUPERSEDES_RELATION_ID = 'sprout://relations/supersedes';
export const CONTRADICTS_RELATION_ID = 'sprout://relations/contradicts';
export const DERIVED_FROM_RELATION_ID = 'sprout://relations/derived-from';
export const PREMISE_OF_RELATION_ID = 'sprout://relations/premise-of';
export const DERIVES_RELATION_ID = 'sprout://relations/derives';
export const MENTIONS_RELATION_ID = 'sprout://relations/mentions';
export const APPLIES_TO_RELATION_ID = 'sprout://relations/applies-to';
export const MEMBER_OF_RELATION_ID = 'sprout://relations/member-of';
export const OWNS_RELATION_ID = 'sprout://relations/owns';
export const ALIAS_OF_RELATION_ID = 'sprout://relations/alias-of';
export const CAUSED_BY_RELATION_ID = 'sprout://relations/caused-by';
export const RESOLVED_BY_RELATION_ID = 'sprout://relations/resolved-by';
export const SIMILAR_TO_RELATION_ID = 'sprout://relations/similar-to';
export const MESSAGE_IN_CONVERSATION_RELATION_ID = 'sprout://relations/message-in-conversation';
export const AUTHORED_BY_RELATION_ID = 'sprout://relations/authored-by';
export const EVIDENCED_BY_RELATION_ID = 'sprout://relations/evidenced-by';
export const ABOUT_RELATION_ID = 'sprout://relations/about';

/** Closed today, expected to grow. Stored as a string; see the file comment. */
export const RELATION_ASSERTION_STATUSES = [
    'asserted',
    'disputed',
    'superseded',
    'retracted',
] as const;

const ASSERTED_WINDOW_NOTE =
    'This is the asserted window — when the link is claimed to hold in the world. It is not '
    + 'the edge row\'s storage validity, which records when Sprout believed the link.';

/**
 * The temporal mixin every knowledge relation carries. All three fields are
 * optional: an undated link is still a link, and forcing a guessed date would
 * make the window worthless.
 */
export const RELATION_TEMPORAL_SHAPE = {
    validFrom: z.iso.datetime({offset: true}).optional()
        .describe(`RFC 3339 moment the link started to hold. ${ASSERTED_WINDOW_NOTE}`),
    validUntil: z.iso.datetime({offset: true}).optional()
        .describe(`RFC 3339 moment the link stopped holding. ${ASSERTED_WINDOW_NOTE}`),
    status: z.string().trim().min(1).max(32).optional()
        .describe(
            'Whether the assertion still stands. Closed vocabulary: '
            + `${RELATION_ASSERTION_STATUSES.join(' | ')}. ${ASSERTED_WINDOW_NOTE}`,
        ),
} as const;

function temporal(shape: Readonly<Record<string, z.ZodType>> = {}): z.ZodObject {
    return z.object({...RELATION_TEMPORAL_SHAPE, ...shape}).strict();
}

const ReasonSchema = z.string().trim().min(1).max(2_000);

const ENGINE_OWNED_MODEL = {visibility: 'hidden', write: 'denied'} as const;

export const KNOWLEDGE_RELATIONS: readonly SproutRelation[] = Object.freeze([
    defineRelation({
        id: MESSAGE_IN_CONVERSATION_RELATION_ID,
        name: 'messageInConversation',
        description: 'Connects one exact source message to its source conversation session.',
        from: ['MessageSource'],
        to: ['ConversationSource'],
        cardinality: 'unique',
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: AUTHORED_BY_RELATION_ID,
        name: 'authoredBy',
        description: 'Connects a source message to the concrete identity or person who authored it.',
        from: ['MessageSource'],
        to: ['PrincipalIdentity', 'Person'],
        cardinality: 'oneActive',
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: EVIDENCED_BY_RELATION_ID,
        name: 'evidencedBy',
        description: 'Points a remembered entry at the exact message, run, or external source supporting it.',
        from: [],
        to: ['MessageSource', 'AgentRunSource', 'ExternalSource'],
        schema: z.object({contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()}).strict(),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: ABOUT_RELATION_ID,
        name: 'about',
        description: 'Connects a remembered assertion to its concrete subject.',
        from: [],
        to: [],
        schema: temporal({reason: ReasonSchema.optional()}),
        expansion: {direction: 'out', transit: false, priority: 10},
    }),
    defineRelation({
        id: ALIAS_OF_RELATION_ID,
        name: 'aliasOf',
        description:
            'Marks the source as another name for the target, which is the canonical record. '
            + 'One active target at a time: a record that is an alias of two things is a '
            + 'merge waiting to happen, not an alias.',
        from: [],
        to: [],
        cardinality: 'oneActive',
        schema: temporal({
            reason: ReasonSchema.optional()
                .describe('How the two were established to be the same thing.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: APPLIES_TO_RELATION_ID,
        name: 'appliesTo',
        description:
            'Scopes a normative entry — a decision, rule, preference, recipe, or intent — to '
            + 'what it governs.',
        from: [],
        to: [],
        schema: temporal({
            condition: z.string().trim().min(1).max(2_000).optional()
                .describe('The circumstances under which it applies, when it does not apply always.'),
        }),
        expansion: {direction: 'out', transit: false, priority: 30},
    }),
    defineRelation({
        id: CAUSED_BY_RELATION_ID,
        name: 'causedBy',
        description: 'Points an incident at what brought it about.',
        from: ['Incident'],
        to: [],
        schema: temporal({
            explanation: z.string().trim().min(1).max(4_000).optional()
                .describe('The causal chain, as far as it was established.'),
            contributing: z.boolean().optional()
                .describe(
                    'True when this was a contributing factor rather than the root cause. '
                    + 'Absent means the distinction was never drawn.',
                ),
        }),
        expansion: {direction: 'out', transit: false, priority: 20},
    }),
    defineRelation({
        id: CONTRADICTS_RELATION_ID,
        name: 'contradicts',
        description:
            'Records that two entries cannot both be true. Stored directed for addressability, '
            + 'read as symmetric: neither end is presumed right, and resolving the conflict is '
            + 'a separate act.',
        from: [],
        to: [],
        schema: temporal({
            reason: ReasonSchema.optional()
                .describe('What exactly conflicts between the two.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: DERIVED_FROM_RELATION_ID,
        name: 'derivedFrom',
        description:
            'Points an entry at the material it was drawn from. The convenience inverse of '
            + '"derives" for sources that are not themselves a Derivation.',
        from: [],
        to: [],
        schema: temporal({
            method: z.string().trim().min(1).max(64).optional()
                .describe('How the entry was drawn from the source, in free form.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: DERIVES_RELATION_ID,
        name: 'derives',
        description:
            'Points a derivation at each fact it published. Together with "premiseOf" this is '
            + 'what lets a retracted premise reach everything it supported.',
        from: ['Derivation'],
        to: [],
        schema: temporal({
            confidence: z.number().min(0).max(1).optional()
                .describe('How strongly the derivation stood behind this particular output.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: MEMBER_OF_RELATION_ID,
        name: 'memberOf',
        description: 'Places an entry inside a grouping it belongs to.',
        from: [],
        to: ['Team', 'Project', 'Service'],
        schema: temporal({
            role: z.string().trim().min(1).max(200).optional()
                .describe('What the member does inside the grouping, in free form.'),
        }),
        expansion: {direction: 'both', transit: false, priority: 50},
    }),
    defineRelation({
        id: MENTIONS_RELATION_ID,
        name: 'mentions',
        description:
            'Records that one entry refers to another. Weaker than any typed link: it says the '
            + 'subject came up, not that anything is asserted about it.',
        from: [],
        to: [],
        schema: temporal({
            mention: z.string().trim().min(1).max(500).optional()
                .describe('The surface form used, when it differs from the target\'s own name.'),
        }),
    }),
    defineRelation({
        id: OWNS_RELATION_ID,
        name: 'owns',
        description: 'Records who is accountable for something.',
        from: ['Team', 'Person'],
        to: [],
        schema: temporal({
            role: z.string().trim().min(1).max(200).optional()
                .describe(
                    'The kind of ownership, in free form: primary, backup, on-call, maintainer.',
                ),
        }),
        expansion: {direction: 'both', transit: false, priority: 40},
    }),
    defineRelation({
        id: PREMISE_OF_RELATION_ID,
        name: 'premiseOf',
        description:
            'Points an episode at a derivation it fed. The first term of the provenance triple.',
        from: ['Episode'],
        to: ['Derivation'],
        schema: temporal({
            excerpt: z.string().trim().min(1).max(2_000).optional()
                .describe('The part of the episode the derivation actually relied on.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: RESOLVED_BY_RELATION_ID,
        name: 'resolvedBy',
        description: 'Points an incident at what ended it.',
        from: ['Incident'],
        to: [],
        schema: temporal({
            explanation: z.string().trim().min(1).max(4_000).optional()
                .describe('What was done, and why it worked.'),
        }),
        expansion: {direction: 'out', transit: false, priority: 20},
    }),
    defineRelation({
        id: SIMILAR_TO_RELATION_ID,
        name: 'similarTo',
        description:
            'Records that two entries are near-duplicates or close neighbours. Consolidation '
            + 'reads it to decide what to merge; it never merges on this link alone.',
        from: [],
        to: [],
        schema: temporal({
            score: z.number().min(0).max(1).optional()
                .describe('How close they are, when a similarity was actually computed.'),
            basis: z.string().trim().min(1).max(500).optional()
                .describe('What the similarity was measured on, so an old score can be judged.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
    defineRelation({
        id: SUPERSEDES_RELATION_ID,
        name: 'supersedes',
        description:
            'Marks the source as the current statement and the target as the one it replaces. '
            + 'The replaced entry stays readable: it is what was believed at the time.',
        from: [],
        to: [],
        schema: temporal({
            reason: ReasonSchema.optional()
                .describe('What changed to make the earlier statement wrong or obsolete.'),
        }),
        model: ENGINE_OWNED_MODEL,
    }),
]);

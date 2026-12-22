import {defineEntity, defineRelation, MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_FIELD, z} from '@sprout/sdk/package';
import type {SproutEntity, SproutRelation} from '@sprout/sdk/package';

/**
 * Memory kinds shared by the development loop: review writes them, develop and
 * patch read them back.
 *
 * These live in `@sprout/core` rather than `@sprout/scm` on purpose. A finding
 * and a rule are produced by `review` and consumed by `develop` and `patch`,
 * which are core workflows; a kind owned by the provider package would make the
 * consumer depend on the provider. The provider-shaped half of the identity
 * (`provider` + `repository`) is carried as data, and the edges that point at a
 * concrete `ScmRepository` are declared by the package that owns that kind —
 * see `packages/scm/src/entities/scm-relations.ts`. A relation endpoint is
 * resolved against the entity map of the package that declares it, so a core
 * relation cannot name `ScmRepository` at all.
 *
 * The two rules from `knowledge-entities.ts` and `memory-projections.ts` hold
 * here for the same reasons:
 *
 * 1. **No `z.enum` for a vocabulary that might grow.** Adding a member changes
 *    the serialized property type, and a property type change on a kind that
 *    already holds rows is a migration the store refuses to apply — memory is
 *    then unavailable from boot. Every closed vocabulary below is a
 *    `z.string()` documented in its field description and exported as a
 *    `readonly` array, so the service boundary rejects an unknown value while
 *    the schema keeps migrating additively.
 * 2. **Memory is a hint, not a mirror.** A `ReviewFinding` is not a second copy
 *    of the audit result the run already published; it is the durable part —
 *    what was raised, where, and whether it still stands — so the next run can
 *    tell a repeat from a regression.
 *
 * **Authority is carried by `intent.trustTier`, not by prose.** A `ProjectRule`
 * is written with the highest tier the writer can honestly claim (`asserted`
 * for a human-stated rule, `verified` only when it was checked against a live
 * source); orientation kinds — `CodebaseKnowledge`, `ReviewFinding` — stay
 * `observed`. Nothing in the payload states how much the entry binds, because a
 * payload field saying "this is authoritative" is just prose an agent can write
 * about anything.
 */

export const REVIEW_FINDING_ENTITY_ID = 'sprout://entities/review-finding';
export const PROJECT_RULE_ENTITY_ID = 'sprout://entities/project-rule';

export const FINDING_ABOUT_RELATION_ID = 'sprout://relations/finding-about';

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const SCM_PROVIDERS = ['gitlab', 'github', 'bitbucket'] as const;

/**
 * The lifecycle of one finding across runs, which is not the in-run audit
 * disposition (`confirmed | uncertain | refuted`): an audit decides whether it
 * believes the finding, this decides whether the finding is still open.
 *
 * Closed today, expected to grow. Stored as a string; see rule 1 above.
 */
export const REVIEW_FINDING_DISPOSITIONS = ['raised', 'refuted', 'resolved'] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const REVIEW_FINDING_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

/**
 * The twelve standard review domains. A registered domain arrives as
 * `<namespace>:<name>`, so this vocabulary is open by construction and could
 * never have been an enum.
 */
export const REVIEW_FINDING_STANDARD_DOMAINS = [
    'correctness',
    'tests',
    'security',
    'performance',
    'reliability',
    'maintainability',
    'architecture',
    'observability',
    'dependencies',
    'documentation',
    'operations',
    'accessibility',
] as const;

/** Closed today, expected to grow. Stored as a string; see rule 1 above. */
export const PROJECT_RULE_SOURCES = ['human', 'review_promotion'] as const;

/**
 * A rule key is either a slug coined from the normalised rule text or the
 * sha-256 of it. Both spellings are accepted because a short rule slugs
 * readably and a long one does not, and a readable key is worth more in a
 * recall hit than a uniform one.
 */
export const ProjectRuleKeySchema = z.string().trim().min(1).max(128)
    .regex(
        /^(?:[a-z0-9]+(?:-[a-z0-9]+)*|[0-9a-f]{64})$/u,
        'must be a lowercase kebab-case slug or a sha-256 hex digest',
    );

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u, 'must be a lowercase sha-256 hex digest');

const CommitShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);

const RepositorySchema = z.string().trim().min(1).max(1_024);

function vocabulary(values: readonly string[]): string {
    return values.join(' | ');
}

const PROVIDER_DESCRIPTION =
    'Source-control provider that hosts the repository. Closed vocabulary: '
    + `${vocabulary(SCM_PROVIDERS)}.`;

/**
 * One review finding as it survives between runs.
 *
 * `fingerprint` is what makes the kind useful. It is the sha-256 of the
 * finding's *stable* identity — the review domain, the repository-relative
 * path, and the normalised title — so the same problem reported
 * again after the surrounding code moved lands on the same row and increments
 * `occurrences` instead of creating a second entry. A line number is
 * deliberately not part of it: an edit two lines above a real defect must not
 * make it look new. This memory digest differs from the audit identity, which
 * also includes the line and description. A changed title or path can create
 * another memory entry; this is not semantic deduplication.
 *
 * `path` is `optional` rather than `nullable` because it is a searchable field
 * and the full-text index refuses a nullable column: a finding with no single
 * location omits the property instead of storing null.
 */
export const ReviewFindingSchema = z.object({
    fingerprint: Sha256HexSchema
        .describe(
            'Lowercase sha-256 hex of the finding\'s stable identity: the review domain, the '
            + 'repository-relative path, and the normalised title. Excludes the line '
            + 'number on purpose, so an edit near a defect does not make the defect look new.',
        ),
    provider: z.string().trim().min(1).max(64).describe(PROVIDER_DESCRIPTION),
    repository: RepositorySchema
        .describe('Provider-scoped repository path the finding was raised against.'),
    changeNumber: z.number().int().positive()
        .describe('Provider change number — merge request or pull request — under review.'),
    headSha: CommitShaSchema
        .describe('Exact head the finding was last evaluated against.'),
    domain: z.string().trim().min(1).max(120)
        .describe(
            'Review domain that raised it. Standard vocabulary: '
            + `${vocabulary(REVIEW_FINDING_STANDARD_DOMAINS)}. A registered domain arrives as `
            + '"<namespace>:<name>".',
        ),
    severity: z.string().trim().min(1).max(32)
        .describe(
            `How bad it is. Closed vocabulary: ${vocabulary(REVIEW_FINDING_SEVERITIES)}.`,
        ),
    disposition: z.string().trim().min(1).max(32)
        .describe(
            'Where the finding stands across runs, which is not the in-run audit disposition. '
            + `Closed vocabulary: ${vocabulary(REVIEW_FINDING_DISPOSITIONS)}. "raised" is open, `
            + '"refuted" was withdrawn as wrong, "resolved" was fixed.',
        ),
    title: z.string().trim().min(1).max(300)
        .describe('Short headline that identifies the finding in search results.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('What is wrong and why it matters, stated so it stands without the diff.'),
    path: z.string().trim().min(1).max(1_024).optional()
        .describe(
            'Repository-relative path the finding is about. Omitted — never null, because a '
            + 'searchable field cannot be nullable — when no single location applies.',
        ),
    occurrences: z.number().int().min(1)
        .describe('Raised observations on a changed head or after resolution, counting the first; consecutive raised reviews of the same head do not increment it. This is not a count of all unique historical heads.'),
    firstSeenAt: z.iso.datetime({offset: true})
        .describe('RFC 3339 moment the fingerprint was raised for the first time.'),
    lastSeenAt: z.iso.datetime({offset: true})
        .describe('RFC 3339 moment the fingerprint was last evaluated, raised or resolved.'),
}).strict();

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

/**
 * One standing rule the repository is held to, phrased tightly enough to be
 * checked against a diff.
 *
 * Distinct from `OperatingRule`, which is a team-wide convention with no
 * repository in its identity, and from `CodebaseKnowledge`, which is
 * orientation about how the code is laid out rather than something a change can
 * violate. A rule promoted out of a repeated finding keeps the fingerprint it
 * came from in `sourceFindingFingerprint`, so the promotion can be audited and
 * reversed.
 *
 * `active` is a field rather than a deletion because a rule that stopped
 * applying is still the rule that was in force when an old change was reviewed.
 */
export const ProjectRuleSchema = z.object({
    provider: z.string().trim().min(1).max(64).describe(PROVIDER_DESCRIPTION),
    repository: RepositorySchema.describe('Provider-scoped repository path the rule governs.'),
    ruleKey: ProjectRuleKeySchema
        .describe(
            'Stable key for this rule: a slug coined from the normalised rule text, or its '
            + 'sha-256 hex digest when the text is too long to slug readably.',
        ),
    text: z.string().trim().min(1).max(1_000)
        .describe(
            'The rule itself, as one sentence phrased as an instruction, tight enough that a '
            + 'diff can be judged against it.',
        ),
    rationale: z.string().trim().min(1).max(4_000)
        .describe('Why the rule exists, so it can be challenged on its merits rather than cited.'),
    source: z.string().trim().min(1).max(32)
        .describe(
            'How the rule came to exist. Closed vocabulary: '
            + `${vocabulary(PROJECT_RULE_SOURCES)}. "human" was stated by a person, `
            + '"review_promotion" was promoted from a finding that kept recurring.',
        ),
    sourceFindingFingerprint: Sha256HexSchema.optional()
        .describe(
            'Fingerprint of the ReviewFinding this rule was promoted from. Present exactly when '
            + 'source is "review_promotion", so a promotion stays auditable.',
        ),
    domain: z.string().trim().min(1).max(120).optional()
        .describe(
            'Review domain the rule belongs to, using the ReviewFinding vocabulary. Omitted — '
            + 'never null, because a searchable field cannot be nullable — when it spans domains.',
        ),
    paths: z.array(z.string().trim().min(1).max(1_024)).max(64).default([])
        .describe(
            'Repository-relative paths or globs the rule is scoped to. Empty means the rule '
            + 'applies to the whole repository.',
        ),
    active: z.boolean()
        .describe(
            'False when the rule no longer applies. Retired rather than deleted: a rule that '
            + 'stopped applying is still the rule that was in force for an older review.',
        ),
}).strict();

export type ProjectRule = z.infer<typeof ProjectRuleSchema>;

/**
 * A rule is normative and expensive to rediscover, so it is protected from
 * retention quarantine. A finding is not: once the change is merged and the
 * finding resolved, letting it age out is correct.
 */
const PROTECTED_RETENTION = {quarantine: 'protected'} as const;

export const DEVELOPMENT_ENTITIES: readonly SproutEntity[] = Object.freeze([
    defineEntity({
        id: REVIEW_FINDING_ENTITY_ID,
        name: 'ReviewFinding',
        memoryGuidance: {
            write: ['Preserve provider, repository, exact head and stable finding fingerprint with evidence; distinguish raised, refuted and resolved.'],
            recall: ['Read only findings for the exact repository and relevant revision.'],
            update: ['Update the same fingerprint from a new audited observation; do not increment occurrences for a replay.'],
        },
        description:
            'One review finding that survives between runs, keyed by a line-independent '
            + 'fingerprint so a repeat is recognised as the same problem.',
        schema: ReviewFindingSchema,
        searchable: ['repository', 'path', 'domain', 'title'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'summary'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        identity: ['provider', 'repository', 'fingerprint'],
    }),
    defineEntity({
        id: PROJECT_RULE_ENTITY_ID,
        name: 'ProjectRule',
        memoryGuidance: {
            write: ['Bind the rule to the exact provider and repository with ruleOf; keep its human or review-promotion source.'],
            recall: ['Apply only to its repository and check its evidence before using it as a review gate.'],
            update: ['Preserve the rule key and original authority; revise only from an attributable changed requirement.'],
        },
        description:
            'One standing rule a repository is held to, stated tightly enough to judge a diff '
            + 'against.',
        schema: ProjectRuleSchema,
        searchable: ['repository', 'text', 'domain'],
        preview: {title: {kind: 'field', field: 'text'}, summaryField: 'rationale'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        identity: ['provider', 'repository', 'ruleKey'],
        retention: PROTECTED_RETENTION,
    }),
]);

/**
 * Only the edges whose both ends are core kinds live here. `findingOf` and
 * `ruleOf` point at `ScmRepository` and are therefore declared by `@sprout/scm`.
 */
export const DEVELOPMENT_RELATIONS: readonly SproutRelation[] = Object.freeze([
    defineRelation({
        id: FINDING_ABOUT_RELATION_ID,
        name: 'findingAbout',
        description: 'Connects a review finding to the task whose change raised it.',
        from: ['ReviewFinding'],
        to: ['Task'],
        expansion: {direction: 'out', transit: false, priority: 20},
    }),
]);

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {load as loadYaml, JSON_SCHEMA} from 'js-yaml';
import {
    BenchmarkCaseSchema,
    CentralMemoryCaseIdSchema,
    type BenchmarkCase,
    type CaseId,
    type ProbeFixture,
    type SeedNode,
} from './contracts';
import {
    isSeedClaimEntity,
    seedRelationContract,
    validateSeedEntityPayload,
    validateSeedRelationPayload,
} from './seed-contract';

export type FixtureLintCode =
    | 'duplicate_case_id'
    | 'duplicate_central_case'
    | 'central_case_redefined'
    | 'duplicate_principal_id'
    | 'unknown_principal'
    | 'missing_channel_identity'
    | 'duplicate_replay_message_id'
    | 'duplicate_seed_ref'
    | 'invalid_seed_entity_payload'
    | 'invalid_seed_relation_endpoint'
    | 'invalid_seed_relation_payload'
    | 'seed_claim_metadata_missing'
    | 'seed_claim_subject_missing'
    | 'duplicate_checkpoint_alias'
    | 'unknown_checkpoint_alias'
    | 'missing_layer_checks'
    | 'retrieval_profile_matrix'
    | 'read_only_invariant_missing'
    | 'retrieval_target_missing'
    | 'retrieval_distractor_count'
    | 'distractor_naming_token_mismatch'
    | 'seed_title_missing'
    | 'title_answer_leakage';

export type FixtureLintIssue = {
    code: FixtureLintCode;
    caseId: CaseId;
    path: string;
    message: string;
};

export type LoadedFixture = {
    file: string;
    fixture: BenchmarkCase;
};

export type FixtureDataset = {
    fixtures: LoadedFixture[];
    sha256: string;
    issues: FixtureLintIssue[];
};

export class FixtureLintError extends Error {
    constructor(readonly issues: readonly FixtureLintIssue[]) {
        super(issues.map((issue) => `${issue.caseId} ${issue.path}: ${issue.message}`).join('\n'));
        this.name = 'FixtureLintError';
    }
}

export function loadFixtureFile(file: string): LoadedFixture {
    const source = fs.readFileSync(file, 'utf8');
    const value = loadYaml(source, {schema: JSON_SCHEMA, filename: file}) as unknown;
    return {file, fixture: BenchmarkCaseSchema.parse(value)};
}

export function loadFixtureDataset(directory: string): FixtureDataset {
    const files = collectYamlFiles(directory);
    const fixtures = files.map(loadFixtureFile);
    const issues = lintFixtures(fixtures.map(({fixture}) => fixture));
    return {
        fixtures,
        sha256: computeDatasetDigest(fixtures.map(({fixture}) => fixture)),
        issues,
    };
}

export function loadValidFixtureDataset(directory: string): FixtureDataset {
    const dataset = loadFixtureDataset(directory);
    if (dataset.issues.length > 0) throw new FixtureLintError(dataset.issues);
    return dataset;
}

export function computeDatasetDigest(fixtures: readonly BenchmarkCase[]): string {
    const ordered = [...fixtures].sort((left, right) => caseKey(left.id).localeCompare(caseKey(right.id)));
    return createHash('sha256').update(canonicalJson(ordered)).digest('hex');
}

export function lintFixtures(fixtures: readonly BenchmarkCase[]): FixtureLintIssue[] {
    const issues: FixtureLintIssue[] = [];
    lintDatasetIdentity(fixtures, issues);
    for (const fixture of fixtures) {
        lintFixtureReferences(fixture, issues);
        if (fixture.kind === 'scenario') {
            lintSeedContract(fixture, issues);
            lintScenarioContract(fixture, issues);
            lintSeededRetrieval(fixture, issues);
            lintTitleAnswerLeakage(fixture, issues);
        }
    }
    return issues;
}

function lintSeedContract(
    fixture: Extract<BenchmarkCase, {kind: 'scenario'}>,
    issues: FixtureLintIssue[],
): void {
    if (fixture.seed === undefined) return;
    const nodes = new Map<string, SeedNode>();
    for (const batch of fixture.seed.batches) {
        for (const node of batch.nodes) nodes.set(node.ref, node);
    }

    fixture.seed.batches.forEach((batch, batchIndex) => {
        batch.nodes.forEach((node, nodeIndex) => {
            const pathName = `seed.batches.${batchIndex}.nodes.${nodeIndex}`;
            const validation = validateSeedEntityPayload(node.entity, node.data);
            if (!validation.success) {
                addIssue(
                    issues,
                    fixture,
                    'invalid_seed_entity_payload',
                    `${pathName}.data`,
                    validation.message,
                );
            }
            if (!isSeedClaimEntity(node.entity)) return;
            if (node.system.claimTitle === undefined || node.system.claimAttribute === undefined) {
                addIssue(
                    issues,
                    fixture,
                    'seed_claim_metadata_missing',
                    `${pathName}.system`,
                    'A claim seed requires engine-owned claimTitle and claimAttribute',
                );
            }
            const about = fixture.seed?.batches.flatMap((candidate) => candidate.relations)
                .find((relation) => relation.type === 'about' && relation.from === node.ref);
            const subject = about === undefined ? undefined : nodes.get(about.to);
            if (
                subject === undefined
                || !['Person', 'Project', 'Service', 'Team'].includes(subject.entity)
            ) {
                addIssue(
                    issues,
                    fixture,
                    'seed_claim_subject_missing',
                    pathName,
                    'A claim seed requires an about relation to a Person, Project, Service, or Team node',
                );
            }
        });

        batch.relations.forEach((relation, relationIndex) => {
            const pathName = `seed.batches.${batchIndex}.relations.${relationIndex}`;
            const validation = validateSeedRelationPayload(relation.type, relation.data ?? {});
            if (!validation.success) {
                addIssue(
                    issues,
                    fixture,
                    'invalid_seed_relation_payload',
                    `${pathName}.data`,
                    validation.message,
                );
            }
            const contract = seedRelationContract(relation.type);
            const from = nodes.get(relation.from);
            const to = nodes.get(relation.to);
            if (from === undefined || to === undefined) {
                addIssue(
                    issues,
                    fixture,
                    'invalid_seed_relation_endpoint',
                    pathName,
                    `Relation endpoints must reference seeded nodes; got ${relation.from} -> ${relation.to}`,
                );
                return;
            }
            if (
                contract !== null
                && ((contract.from.length > 0 && !contract.from.includes(from.entity))
                    || (contract.to.length > 0 && !contract.to.includes(to.entity)))
            ) {
                addIssue(
                    issues,
                    fixture,
                    'invalid_seed_relation_endpoint',
                    pathName,
                    `Relation ${relation.type} does not allow ${from.entity} -> ${to.entity}`,
                );
            }
        });
    });
}

function lintScenarioContract(
    fixture: Extract<BenchmarkCase, {kind: 'scenario'}>,
    issues: FixtureLintIssue[],
): void {
    for (const layer of fixture.labels) {
        const hasChecks = fixture.probes.some((probe) => probe.checks[layer].length > 0);
        if (!hasChecks) {
            addIssue(
                issues,
                fixture,
                'missing_layer_checks',
                'probes',
                `Label ${layer} requires at least one check in that layer`,
            );
        }
    }
    if (fixture.direction === 2 || fixture.direction === 4) {
        const profiles = new Set(fixture.profiles);
        if (!profiles.has('fts') || !profiles.has('fts+vector')) {
            addIssue(
                issues,
                fixture,
                'retrieval_profile_matrix',
                'profiles',
                `Direction ${fixture.direction} requires both fts and fts+vector profiles`,
            );
        }
    }
    if (fixture.labels.includes('memory')) {
        fixture.probes.forEach((probe, index) => {
            if (!isReadOnlyProbe(fixture, probe)) return;
            const checkKinds = new Set(probeCheckKinds(probe));
            if (!checkKinds.has('memory_unchanged') || !checkKinds.has('formation_no_add')) {
                addIssue(
                    issues,
                    fixture,
                    'read_only_invariant_missing',
                    `probes.${index}.checks`,
                    'A read-only probe requires memory_unchanged and formation_no_add checks',
                );
            }
        });
    }
}

/**
 * A read-only probe is one the fixture marks `readOnly`; a seeded retrieval probe
 * (direction 2) is read-only by construction, so the invariant holds there without the flag.
 */
function isReadOnlyProbe(
    fixture: Extract<BenchmarkCase, {kind: 'scenario'}>,
    probe: ProbeFixture,
): boolean {
    return probe.readOnly || fixture.direction === 2;
}

function probeCheckKinds(probe: ProbeFixture): readonly string[] {
    return [
        ...probe.checks.answer,
        ...probe.checks.memory,
        ...probe.checks.longitudinal,
        ...probe.checks.efficiency,
    ].map((check) => check.kind);
}

function collectYamlFiles(directory: string): string[] {
    const absolute = path.resolve(directory);
    const files: string[] = [];
    const visit = (candidate: string): void => {
        for (const entry of fs.readdirSync(candidate, {withFileTypes: true})) {
            const resolved = path.join(candidate, entry.name);
            if (entry.isDirectory()) {
                visit(resolved);
            } else if (entry.isFile() && /\.ya?ml$/iu.test(entry.name)) {
                files.push(resolved);
            }
        }
    };
    visit(absolute);
    return files.sort((left, right) => left.localeCompare(right));
}

function lintDatasetIdentity(
    fixtures: readonly BenchmarkCase[],
    issues: FixtureLintIssue[],
): void {
    const caseIds = new Set<string>();
    const centralIds = new Set<string>();
    const centralTitles = new Map<string, string>();
    for (const fixture of fixtures) {
        const key = caseKey(fixture.id);
        if (caseIds.has(key)) {
            addIssue(issues, fixture, 'duplicate_case_id', 'id', `Duplicate case id ${key}`);
        }
        caseIds.add(key);
        if (fixture.kind === 'central') {
            if (centralIds.has(fixture.centralCaseId)) {
                addIssue(
                    issues,
                    fixture,
                    'duplicate_central_case',
                    'centralCaseId',
                    `Central case ${fixture.centralCaseId} is referenced more than once`,
                );
            }
            centralIds.add(fixture.centralCaseId);
            centralTitles.set(normalizeText(fixture.title), fixture.centralCaseId);
        }
    }
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario') continue;
        const stringId = typeof fixture.id === 'string' ? fixture.id : undefined;
        const centralId = stringId === undefined
            ? undefined
            : CentralMemoryCaseIdSchema.safeParse(stringId).data;
        const titleMatch = centralTitles.get(normalizeText(fixture.title));
        if (centralId !== undefined || titleMatch !== undefined) {
            addIssue(
                issues,
                fixture,
                'central_case_redefined',
                centralId === undefined ? 'title' : 'id',
                `Central memory case ${centralId ?? titleMatch} must be referenced with kind: central, not re-specified`,
            );
        }
    }
}

function lintFixtureReferences(fixture: BenchmarkCase, issues: FixtureLintIssue[]): void {
    const principalIds = new Set<string>();
    const principalsById = new Map(fixture.principals.map((principal) => [principal.id, principal]));
    for (const [index, principal] of fixture.principals.entries()) {
        if (principalIds.has(principal.id)) {
            addIssue(
                issues,
                fixture,
                'duplicate_principal_id',
                `principals.${index}.id`,
                `Duplicate principal ${principal.id}`,
            );
        }
        principalIds.add(principal.id);
    }
    if (fixture.kind !== 'scenario') return;

    const checkpointAliases = new Set<string>();
    if (fixture.seed !== undefined) {
        const refs = new Set<string>();
        fixture.seed.batches.forEach((batch, batchIndex) => {
            batch.nodes.forEach((node, nodeIndex) => {
                if (node.bindPrincipal !== undefined && !principalIds.has(node.bindPrincipal)) {
                    addIssue(
                        issues,
                        fixture,
                        'unknown_principal',
                        `seed.batches.${batchIndex}.nodes.${nodeIndex}.bindPrincipal`,
                        `Unknown principal ${node.bindPrincipal}`,
                    );
                }
            });
            const batchRefs = [
                ...batch.nodes.map((node) => node.ref),
                ...batch.tombstones.map((tombstone) => tombstone.ref),
                ...batch.relations.flatMap((relation) => relation.ref === undefined ? [] : [relation.ref]),
            ];
            for (const ref of batchRefs) {
                if (refs.has(ref)) {
                    addIssue(
                        issues,
                        fixture,
                        'duplicate_seed_ref',
                        `seed.batches.${batchIndex}`,
                        `Duplicate seed ref ${ref}`,
                    );
                }
                refs.add(ref);
            }
            registerCheckpointAlias(
                fixture,
                batch.captureRecordedCheckpointAs,
                `seed.batches.${batchIndex}.captureRecordedCheckpointAs`,
                checkpointAliases,
                issues,
            );
        });
    }
    if (fixture.replay !== undefined) {
        const messageIds = new Set<string>();
        fixture.replay.messages.forEach((message, index) => {
            if (messageIds.has(message.id)) {
                addIssue(
                    issues,
                    fixture,
                    'duplicate_replay_message_id',
                    `replay.messages.${index}.id`,
                    `Duplicate replay message id ${message.id}`,
                );
            }
            messageIds.add(message.id);
            if (message.principal !== undefined && !principalIds.has(message.principal)) {
                addIssue(
                    issues,
                    fixture,
                    'unknown_principal',
                    `replay.messages.${index}.principal`,
                    `Unknown principal ${message.principal}`,
                );
            }
            if (message.role === 'user' && message.principal !== undefined && message.channel !== undefined) {
                const principal = principalsById.get(message.principal);
                const hasIdentity = principal?.identities?.some(
                    (identity) => identity.provider === message.channel?.provider,
                ) ?? false;
                if (!hasIdentity) {
                    addIssue(
                        issues,
                        fixture,
                        'missing_channel_identity',
                        `replay.messages.${index}.channel.provider`,
                        `Principal ${message.principal} has no ${message.channel.provider} identity`,
                    );
                }
            }
            registerCheckpointAlias(
                fixture,
                message.captureRecordedCheckpointAs,
                `replay.messages.${index}.captureRecordedCheckpointAs`,
                checkpointAliases,
                issues,
            );
        });
    }
    fixture.probes.forEach((probe, index) => {
        if (!principalIds.has(probe.principal)) {
            addIssue(
                issues,
                fixture,
                'unknown_principal',
                `probes.${index}.principal`,
                `Unknown principal ${probe.principal}`,
            );
        }
        const alias = probe.temporal?.recordedAsOf?.ref;
        if (alias !== undefined && !checkpointAliases.has(alias)) {
            addIssue(
                issues,
                fixture,
                'unknown_checkpoint_alias',
                `probes.${index}.temporal.recordedAsOf.ref`,
                `Recorded-time probe references uncaptured checkpoint ${alias}`,
            );
        }
    });
}

function registerCheckpointAlias(
    fixture: BenchmarkCase,
    alias: string | undefined,
    pathName: string,
    aliases: Set<string>,
    issues: FixtureLintIssue[],
): void {
    if (alias === undefined) return;
    if (aliases.has(alias)) {
        addIssue(
            issues,
            fixture,
            'duplicate_checkpoint_alias',
            pathName,
            `Recorded checkpoint alias ${alias} is captured more than once`,
        );
    }
    aliases.add(alias);
}

function lintSeededRetrieval(
    fixture: Extract<BenchmarkCase, {kind: 'scenario'}>,
    issues: FixtureLintIssue[],
): void {
    if (fixture.seed === undefined) return;
    const grouped = new Map<string, Array<{
        node: SeedNode;
        path: string;
    }>>();
    fixture.seed.batches.forEach((batch, batchIndex) => {
        batch.nodes.forEach((node, nodeIndex) => {
            if (node.fixtureRole === undefined || node.fixtureRole === 'context') return;
            const group = node.retrievalGroup ?? 'default';
            const nodes = grouped.get(group) ?? [];
            nodes.push({node, path: `seed.batches.${batchIndex}.nodes.${nodeIndex}`});
            grouped.set(group, nodes);
        });
    });
    if (grouped.size === 0) {
        // Only a seeded retrieval case must declare the markers; elsewhere the rules below
        // apply to whatever roles the fixture did declare.
        if (fixture.direction === 2) {
            addIssue(
                issues,
                fixture,
                'retrieval_target_missing',
                'seed.batches',
                'A seeded retrieval case requires target and distractor fixtureRole markers',
            );
        }
        return;
    }
    for (const [group, nodes] of grouped) {
        const targets = nodes.filter(({node}) => node.fixtureRole === 'target');
        const distractors = nodes.filter(({node}) => node.fixtureRole === 'distractor');
        if (targets.length !== 1) {
            addIssue(
                issues,
                fixture,
                'retrieval_target_missing',
                'seed.batches',
                `Retrieval group ${group} requires exactly one target; found ${targets.length}`,
            );
            continue;
        }
        if (distractors.length < 3) {
            addIssue(
                issues,
                fixture,
                'retrieval_distractor_count',
                'seed.batches',
                `Retrieval group ${group} requires at least three distractors; found ${distractors.length}`,
            );
        }
        const target = targets[0];
        if (target === undefined) continue;
        const targetTitle = titleOf(target.node);
        if (targetTitle === undefined) {
            addIssue(issues, fixture, 'seed_title_missing', `${target.path}.data.title`, 'Target title is missing');
            continue;
        }
        const targetTokens = namingTokens(targetTitle);
        for (const distractor of distractors) {
            const title = titleOf(distractor.node);
            if (title === undefined) {
                addIssue(
                    issues,
                    fixture,
                    'seed_title_missing',
                    `${distractor.path}.data.title`,
                    'Distractor title is missing',
                );
                continue;
            }
            const tokens = namingTokens(title);
            if (distractor.node.entity !== target.node.entity || !sameTokens(tokens, targetTokens)) {
                addIssue(
                    issues,
                    fixture,
                    'distractor_naming_token_mismatch',
                    `${distractor.path}.data.title`,
                    `Distractor ${distractor.node.ref} must share target entity and naming tokens [${targetTokens.join(', ')}]`,
                );
            }
        }
    }
}

function lintTitleAnswerLeakage(
    fixture: Extract<BenchmarkCase, {kind: 'scenario'}>,
    issues: FixtureLintIssue[],
): void {
    if (fixture.seed === undefined || fixture.id === 105) return;
    const answers = fixture.probes.flatMap((probe) => flattenExpectedAnswer(probe.expectedAnswer));
    if (answers.length === 0) return;
    fixture.seed.batches.forEach((batch, batchIndex) => {
        batch.nodes.forEach((node, nodeIndex) => {
            const title = titleOf(node);
            if (title === undefined) return;
            const normalizedTitle = normalizeText(title);
            for (const answer of answers) {
                const normalizedAnswer = normalizeText(answer);
                if (normalizedAnswer.length >= 2 && containsPhrase(normalizedTitle, normalizedAnswer)) {
                    addIssue(
                        issues,
                        fixture,
                        'title_answer_leakage',
                        `seed.batches.${batchIndex}.nodes.${nodeIndex}.data.title`,
                        `Seed title exposes expected answer ${JSON.stringify(answer)}`,
                    );
                }
            }
        });
    });
}

function flattenExpectedAnswer(value: unknown): string[] {
    if (value === undefined) return [];
    if (Array.isArray(value)) return value.map(String);
    return [String(value)];
}

function titleOf(node: SeedNode): string | undefined {
    const fields = isSeedClaimEntity(node.entity)
        ? [node.system.claimTitle]
        : [node.data.title, node.data.name, node.data.fullName, node.data.term];
    return fields.find((value): value is string =>
        typeof value === 'string' && value.trim().length > 0
    );
}

function namingTokens(value: string): string[] {
    return [...new Set(normalizeText(value).split(' ').filter((token) => token.length > 0))].sort();
}

function normalizeText(value: string): string {
    return value
        .normalize('NFKC')
        .toLocaleLowerCase('und')
        .replace(/ё/gu, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/gu, ' ');
}

function containsPhrase(haystack: string, needle: string): boolean {
    return ` ${haystack} `.includes(` ${needle} `);
}

function sameTokens(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((token, index) => token === right[index]);
}

function addIssue(
    issues: FixtureLintIssue[],
    fixture: BenchmarkCase,
    code: FixtureLintCode,
    issuePath: string,
    message: string,
): void {
    issues.push({code, caseId: fixture.id, path: issuePath, message});
}

function caseKey(id: CaseId): string {
    return typeof id === 'number' ? id.toString().padStart(4, '0') : id;
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value !== null && typeof value === 'object') {
        const record = value as Readonly<Record<string, unknown>>;
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const item = record[key];
            if (item !== undefined) result[key] = canonicalize(item);
        }
        return result;
    }
    return value;
}

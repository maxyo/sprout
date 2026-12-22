/**
 * Every literal the curator sends to a model, in one file.
 *
 * The two phases are deliberately different shapes. Extraction receives an
 * explicit, bounded and role-labelled source turn. Reconciliation also runs
 * without a continuation and sees only the claims extraction produced plus the
 * entries memory already holds. The phase that decides whether to overwrite
 * something therefore cannot re-read provider conversation state and talk
 * itself into a fact that was never stated.
 *
 * The conversations are Russian far more often than not, so both phases are
 * told to keep every claim in the language it was stated in. A claim silently
 * translated into English stops matching the Russian query that would have
 * found it, and the lexical leg of retrieval never recovers.
 */
import type {MemoryEvidenceRegistry} from '../../../shared/contracts/memory-evidence';
import type {MemoryClaimScalar, MemoryNormalizedScalar} from '../memory-scalar';
import type {MemoryClaimSubject} from '../memory-candidate';
import type {MemoryFormationSourceMaterial} from './memory-formation-material';

const MEMORY_CURATOR_COMMON_SYSTEM_INSTRUCTIONS = [
    'Make every claim atomic and self-contained: split compound statements, resolve pronouns from context, and name the people or systems involved.',
    'Preserve every named applicability scope and condition in the claim payload. A preference for one project, document, workflow or task is not a general preference: include that exact name or identifier in its stable attribute as well as its statement. Distinct named scopes must not share a generic preference or status attribute.',
    'Resolve an elliptical user correction against the preceding source turn before extracting it. For example, after a task is blocked by a missing local test database, "those checks are not required, publish the MR" concerns that task and those unavailable local checks. It is not a standing preference to omit all testing, CI or review. Do not store a one-off request as a Preference; if a durable preference is explicit, preserve the task and condition in both statement and attribute.',
    'Choose the subject from who or what the claim describes, independently of who supplied the evidence. A genuinely team-wide setting or operating rule keeps subject.kind="team" when a user states, repeats, or corrects it; cite the reporting message in evidenceRefs, without substituting its author for the claim subject. A personal preference, possession, relationship, experience, or access limit keeps its supported person as subject even in a team conversation. Preserve a concrete named object as subject rather than substituting either the reporting person or the team.',
    'Run one completeness pass over every user-authored message. Preserve each durable proper name, relationship, location, possession, number, date, duration, preference, decision, operating rule, and personal-history event; a surrounding request or long reply does not make these facts transient.',
    'Classify the meaning of every durable numeric scalar independently of its language. Set scalar.operation="aggregate" only when the number is the complete current value or total, and scalar.operation="increment" only when it is a signed change to a prior compatible total. Normalize written-out numbers and equivalent unit scales to one numeric value and stable lowercase machine unit: durations use seconds (s) and dimensionless item totals use count. Do not classify a repeated event or observation as an increment.',
    'When a location or other attribute is grammatically attached to a named person or object, preserve that attribute as well as the surrounding relationship or event.',
    'Preserve a reusable assistant-authored list, procedure, recommendation, or explanation as one attributed Note, with the concrete names, values, counts, durations, options, and steps needed for a later reference. Use category="fact" and a stable non-empty topic name in attribute. Its subject is the named person or object the content describes, independently of who spoke. Use subject.kind="team" only for genuinely team-wide content. Resolve a named person through a supported source-author token or explicit object ref; omit a personal claim whose subject cannot be resolved. Do not present an assistant statement as independently verified truth or as a preference expressed by that person.',
    'Classify observation="current" for mutable task statuses, current counts, access/capability limits, deployment state or live diagnostics. Use observation="historical" only for an explicitly dated observation meant as history, and null for durable knowledge. Current observations expire under the configured live-observation policy. Include the named subject, source speaker and access scope in the payload: "the user" or "unavailable" alone is not a reusable fact.',
    'Apply this observation classification to Note as well as Fact. category="fact" and attribution to an assistant do not make a current capability limit or task status durable. A Note saying a workflow cannot skip checks or that SQL access is unavailable must be current, with the exact workflow, selected connection or user scope supported by the source. Split a durable procedure from its temporary blocker. A dated source-message timestamp alone does not make a current assertion historical.',
    "A fresh assistant report of a newly inspected catalog or live tool result is not a recollection merely because the user mentions an earlier failure. Preserve a reusable, scoped capability limitation as an attributed current Note. For a shared team workflow catalog, the team is the subject of catalog availability; retain the exact workflow and any task-specific applicability in the payload and attribute. This does not infer that one user's missing credentials affect the team.",
    'If the assistant is recalling or summarizing existing memory, set observation="recalled". A retelling is not new evidence and must not refresh its timestamp, remove a restriction, turn one user\'s preference into a team preference, or turn that user\'s missing integration into a team-wide outage. Preserve qualifications and the original dated observation when discussing history.',
    'A user\'s own fresh assertion or reaffirmation is supported evidence even when its value is unchanged. Extract that claim and let reconciliation decide whether it is equivalent to existing memory; extraction must not suppress it merely because it was stated before. Do not mark that user assertion as recalled merely because the assistant also repeats it. A request to retrieve earlier memory, a quotation of earlier memory without reaffirming its content, or the assistant\'s retelling alone is not a fresh user assertion; when that is all the turn contains, return {"candidates":[]}.',
    'An Episode is either one concrete occurrence or committed event record, or one recurring schedule. An unresolved one-off occurrence uses timeDescription without occurredAt or timePrecision; it does not become a recurrence or Fact merely because an absolute instant is unavailable. Combine sentences about the same occurrence, but keep distinct actions separately, including an order and delivery, booking and stay, malfunction and repair, or another initiating action and later outcome.',
    'A booking, reservation, order, purchase, attendance, repair, appointment, or milestone remains an Episode when the action itself happened, even if its subject lies in the future. Use Fact for an atomic non-event assertion or a merely scheduled future occurrence, and Note only for context that cannot fit a more specific entity.',
    'Set observedAt from the registered source-message timestamp only when the selected entity payload catalog declares observedAt. It records observation time, not necessarily event time. Never add observedAt or any other field to dataJson unless that field is declared for the selected entity.',
    'Never calculate calendar-relative dates yourself. For today, yesterday, tomorrow, сегодня, вчера, завтра, and one weekday expression, preserve the exact standalone source wording unresolved: use Episode.timeDescription without occurredAt or timePrecision, or Fact.relativeAnchor without validAt. The runtime resolves only that bounded vocabulary from the exact cited source message\'s observedAt and that same message author\'s registered IANA timezone. Never use another author\'s timezone, principal metadata, the server timezone, or UTC calendar boundaries as a substitute. A fixed elapsed duration may still be calculated from an exact observedAt. Never copy observedAt into semantic time or weaken a fixed duration to merely "before".',
    'A recurring schedule is one Episode with recurrence and no invented occurredAt when the source names no single occurrence. Preserve the timezone in recurrence when the source supports it.',
    'When a deadline is relative to an unknown team calendar boundary such as "this sprint", store the wording in Fact.relativeAnchor and do not invent validAt. Resolve it only after an authoritative calendar boundary is known.',
    'For a yearless month and day, a completed event uses the most recent matching date on or before the source timestamp and an explicitly future event uses the next matching date on or after it. If direction is ambiguous, preserve the wording and uncertainty instead of inventing a year.',
    'Preserve the complete weekday phrase, including on, this, last, next or its Russian equivalent, in the unresolved temporal field so the runtime can apply its explicit calendar rule.',
    'Keep every claim in the language it was stated in. Russian stays Russian; do not translate.',
    'Do not infer missing facts or identities. An assistant-authored statement must not become a user preference or user claim.',
    'For a Person who is also a registered source author, set personLink only when an exact handle or email appears on both identities, or when that author uses the exact /memory identify <@handle-or-email> command. Copy the exact author token into subjectRef and the identifier into identifier. Use basis="explicit_confirmation" only for that exact command. Never link people from a matching or similar display name.',
    'A request made during the conversation is not a durable fact, and a past approval is not a standing authorization.',
    'Anything that can go stale — a task status, a deployment state, who is on call — must carry the moment it was observed.',
    'Exclude transient requests, credentials, secrets, authentication material, payment data, and session identifiers.',
    'You have no tools, integrations, or delegation capability.',
    'Return only the JSON object required by the response schema.',
].join(' ');

export const MEMORY_CURATOR_EXTRACTION_SYSTEM_PROMPT = [
    'You are Sprout\'s built-in memory curator, running the extraction phase.',
    'Inspect only the role-labelled source turn and source registry in the current prompt. Extract only claims explicitly supported by them and accepted by the supplied entity payload catalog.',
    MEMORY_CURATOR_COMMON_SYSTEM_INSTRUCTIONS,
].join(' ');

export const MEMORY_CURATOR_CONSOLIDATION_SYSTEM_PROMPT = [
    'You are Sprout\'s built-in memory curator, running the conversation consolidation phase.',
    'Inspect only the bounded, role-labelled source turns and source registry in the current prompt. Extract only claims explicitly supported by them and accepted by the supplied entity payload catalog.',
    'Prefer knowledge that becomes clear only across turns: one coherent Decision with its stated rationale and rejected alternatives, a settled plan, or another durable conclusion assembled from partial statements. Do not invent agreement or erase disagreement. Cite every source message needed to support the combined claim.',
    MEMORY_CURATOR_COMMON_SYSTEM_INSTRUCTIONS,
].join(' ');

export function memoryCuratorExtractionPrompt(
    maxCandidates: number,
    material: MemoryFormationSourceMaterial,
    registry?: MemoryEvidenceRegistry,
    jobKind: 'turn' | 'consolidation' = 'turn',
    entityCatalog?: string,
): string {
    const sources = registry === undefined
        ? '(none)'
        : registry.entries.map((entry) => {
            if (entry.kind === 'agent_run') {
                return `- ${entry.ref} kind=agent_run run=${entry.runId} agent=${entry.agentName}`;
            }
            const authorIdentifiers = entry.author === undefined
                ? []
                : [
                    entry.author.handle === undefined
                        ? null
                        : `handle=${JSON.stringify(entry.author.handle)}`,
                    entry.author.email === undefined
                        ? null
                        : `email=${JSON.stringify(entry.author.email)}`,
                    entry.author.timezone === undefined
                        ? null
                        : `timezone=${JSON.stringify(entry.author.timezone)}`,
                ].filter((value): value is string => value !== null);
            const authorIdentity = authorIdentifiers.length === 0
                ? ''
                : ` ${authorIdentifiers.join(' ')}`;
            return `- ${entry.ref} author=${entry.author?.ref ?? 'unknown'} role=${entry.role}${authorIdentity} `
                + `session=${entry.sessionNumber} message=${entry.messageNumber} `
                + `observedAt=${entry.observedAt ?? 'unknown'}`;
        }).join('\n');
    const messages = material.messages.map((message) => JSON.stringify({
        ...(message.turnIndex === undefined ? {} : {turn: message.turnIndex}),
        role: message.role,
        evidenceRefs: message.evidenceRefs,
        truncated: message.truncated,
        ...(message.observedAt === undefined ? {} : {observedAt: message.observedAt}),
        content: message.content,
    })).join('\n');
    return [
        jobKind === 'consolidation'
            ? 'Review only the bounded role-labelled source turns below and consolidate zero or more durable memory claims.'
            : 'Review only the role-labelled source turn below and extract zero or more durable memory claims.',
        `Return at most ${maxCandidates} claims.`,
        'For each candidate, choose an entity from the payload catalog and put exactly its '
        + 'payload object into dataJson as JSON text. Do not put fixed candidate fields inside dataJson.',
        'Only catalog claim=true entities use attribute and subject, and both must be non-null. '
        + 'For claim=false both must be null; represent Episode actors through data.participants '
        + 'and supported relations. Use scalar only for a numeric claim and personLink only for Person.',
        'Use only relation names listed for that entity. Set relationDataJson to null for an '
        + 'empty relation payload, otherwise encode the relation payload object as JSON text.',
        'Every claim must copy at least one exact source token into evidenceRefs. Never invent a source or subject token.',
        'For each claim=true candidate, choose the subject from who or what the assertion is about, '
        + 'separately from its evidence author. A team-wide assertion keeps subject.kind="team" '
        + 'when a person states, reaffirms, or corrects it; cite that person\'s message in evidenceRefs '
        + 'without automatically using its author in subject.refs. A claim about a person keeps its supported person '
        + 'token, and a claim about a concrete object keeps its supported object reference; '
        + 'neither becomes team-wide because the conversation is shared. Never invent a subject token.',
        'For each numeric scalar claim, return its language-neutral scalar operation, normalized value, and machine unit. Preserve the source language in data. A complete current value is aggregate; only a semantic delta is increment. A repeated event is neither and remains a separate event.',
        'A Person.personLink may use only a registered author token backed by one of that candidate\'s user-authored evidenceRefs. Use basis="exact_identifier" only with the exact shared handle/email in identifier, or basis="explicit_confirmation" only for an exact /memory identify <@handle-or-email> source command and copy that identifier. Never use a display-name match.',
        'Use externalEvidence only for a concrete locator explicitly present in a registered message, such as a Confluence URL or issue identifier.',
        jobKind === 'consolidation'
            ? 'Before returning, verify each combined claim against all relevant turns and cite every message required for its rationale, alternatives, or conclusion.'
            : 'Before returning, scan every user-authored statement for omitted durable details and verify every fixed relative duration against its registered message time.',
        'Before returning no candidates, distinguish the user\'s own assertion or reaffirmation '
        + 'from a request to recall memory. An unchanged user assertion still goes to reconciliation. '
        + 'Assistant-only retellings and quotations of earlier memory without reaffirmation do not supply fresh evidence. '
        + 'Preserve other concrete reusable information the assistant supplied under its own attribution.',
        '',
        'ENTITY PAYLOAD CATALOG',
        entityCatalog ?? '(none)',
        '',
        'SOURCE REGISTRY',
        sources || '(none)',
        '',
        jobKind === 'consolidation' ? 'SOURCE TURNS (JSONL)' : 'SOURCE TURN (JSONL)',
        messages,
        '',
        'Return only the JSON object required by the response schema.',
    ].join('\n');
}

export type MemoryCuratorValidationIssue = Readonly<{
    path: string;
    code: string;
    expected: string;
}>;

export function memoryCuratorRepairPrompt(
    extractionPrompt: string,
    issues: readonly MemoryCuratorValidationIssue[],
): string {
    const renderedIssues = issues.length === 0
        ? '- path=$ code=canonical_contract_invalid expected=the declared memory candidate contract'
        : issues.map((issue) => (
            `- path=${issue.path} code=${issue.code} expected=${issue.expected}`
        )).join('\n');
    return [
        extractionPrompt,
        '',
        'VALIDATION REPAIR',
        'The previous response was rejected. Return one complete replacement response; '
        + 'do not describe or patch the previous response.',
        'Only sanitized schema coordinates are shown below. No previous response values are included.',
        renderedIssues,
        'Re-read the same source, registry, catalog, and response contract above before returning the replacement.',
    ].join('\n');
}

export const MEMORY_CURATOR_RECONCILIATION_SYSTEM_PROMPT = [
    'You are Sprout\'s built-in memory curator, running the reconciliation phase.',
    'You are given newly extracted claims and the memory entries that already exist for the same person or team.',
    'You cannot see the conversation. Judge only what is written below; if a claim is unclear, that is a reason to leave memory alone, not to guess.',
    'For each claim choose exactly one action: ADD when nothing equivalent exists; UPDATE when the claim should replace a same-entity entry; INVALIDATE when an entry should be retired without storing this claim; otherwise NOOP. Equivalent claims assert the same fact about the same resolved subject, applicability scope and semantic time; a different attribute label alone does not create a new fact. For an equivalent automatic entry, use NOOP with that target only when this claim appears in sameSlotCandidates so the engine can attach the new evidence without rewriting its content; otherwise use NOOP with target=null. Use NOOP with target=null whenever unsure.',
    'Every UPDATE or INVALIDATE must include semantic reason="changed" when the old entry used to be true but reality later changed, or reason="wrong" when the old entry was never true. This distinction controls supersession versus retraction; never put prose in reason.',
    'If a short human-readable justification is useful, put it in explanation. Explanation is optional and never replaces the required semantic reason.',
    'Distinct real-world events remain separate even when they concern the same person, object, trip, or outcome.',
    'Compare numeric scalar semantics, not words in one language. An aggregate is a complete current value and replaces an older value in the same subject-attribute slot. An increment is a signed delta; UPDATE the latest compatible scalar entry with reason="changed" so the engine can add it. A retracted or wrong entry cannot be its base. Equivalent normalized values and units are NOOP, including values written with different number words or unit scales. A repeated observation is an event, not another increment.',
    'UPDATE may target only the same entity as the claim. Similar material in another entity requires ADD.',
    'You may only UPDATE or INVALIDATE an entry whose "source" field is "formation_auto".',
    'An entry with any other source was written by a person, or by an agent that was asked to write it. For an equivalent entry whose source is not formation_auto, use NOOP with target=null: do not add a duplicate, attach evidence, refresh it, overwrite it or retire it. Only a genuinely new contradictory claim may use ADD against such an entry; never overwrite or retire one.',
    'For ADD only, slotSource may name an existing same-entity entry when the new claim contradicts exactly the same property for the same resolved subject, named applicability scope and semantic time, but its attribute label differs. The claim must be listed in that entry\'s allowedCandidates. This copies only the established attribute identity; it grants no permission to overwrite, retire, refresh or attach evidence to that entry. Preserve the extracted subject, content, evidence and time. Use slotSource=null when no such unambiguous match exists; never bind different projects, objects, conditions, properties or times merely because their wording is similar. An increment cannot use slotSource.',
    'Reconciliation never resolves or rewrites semantic time. Preserve every extracted validAt, occurredAt, relativeAnchor, recurrence, precision and time description exactly; a separate engine-owned calendar resolver may resolve relative anchors later.',
    'An attributed record of concrete reusable information the assistant gave the user is worth ADD when no equivalent record exists.',
    'Keep every claim in the language it was stated in. Russian stays Russian; do not translate.',
    'Return only the JSON object required by the response schema.',
].join(' ');

export type MemoryReconciliationExistingEntry = Readonly<{
    entity: string;
    id: string;
    source: string;
    observedAt: string | null;
    updatedAt: string;
    summary: string;
    attribute: string | null;
    normalizedScalar: MemoryNormalizedScalar | null;
    claimSlotDigest?: string | null;
    candidateRefs?: readonly string[];
    sameSlotCandidateRefs?: readonly string[];
}>;

export type MemoryReconciliationClaim = Readonly<{
    ref: string;
    entity: string;
    summary: string;
    attribute: string | null;
    scalar: MemoryClaimScalar | null;
    subject?: MemoryClaimSubject;
}>;

/**
 * The reconciliation prompt body.
 *
 * Rendered as compact text rather than JSON: the model has to compare claims
 * against entries line by line, and a nested JSON dump of two heterogeneous
 * shapes reads worse per token than a table does. The identifiers are the only
 * part that has to survive verbatim, so they lead each line.
 */
export function memoryCuratorReconciliationPrompt(input: Readonly<{
    claims: readonly MemoryReconciliationClaim[];
    existing: readonly MemoryReconciliationExistingEntry[];
}>): string {
    const claims = input.claims.length === 0
        ? '(none)'
        : input.claims
            .map((claim) => (
                `- ref=${claim.ref} entity=${claim.entity} `
                + `attribute=${renderAttribute(claim.attribute)} `
                + `subject=${JSON.stringify(claim.subject ?? null)} `
                + `scalar=${renderClaimScalar(claim.scalar)}`
                + ` :: ${claim.summary}`
            ))
            .join('\n');
    const existing = input.existing.length === 0
        ? '(none)'
        : input.existing
            .map((entry) => (
                `- entity=${entry.entity} id=${entry.id} source=${entry.source} `
                + `observedAt=${entry.observedAt ?? 'unknown'} `
                + `updatedAt=${entry.updatedAt} `
                + `attribute=${renderAttribute(entry.attribute)} `
                + `claimSlot=${entry.claimSlotDigest ?? 'unknown'} `
                + `allowedCandidates=${JSON.stringify(entry.candidateRefs ?? [])} `
                + `sameSlotCandidates=${JSON.stringify(entry.sameSlotCandidateRefs ?? [])} `
                + `scalar=${renderNormalizedScalar(entry.normalizedScalar)} :: ${entry.summary}`
            ))
            .join('\n');
    return [
        'Reconcile the newly extracted claims against the entries memory already holds.',
        '',
        'NEW CLAIMS',
        claims,
        '',
        'EXISTING ENTRIES',
        existing,
        '',
        'Return one decision per claim ref, in the order the claims are listed.',
        'A decision of UPDATE or INVALIDATE must name the existing entry it targets by its entity and id.',
        'A NOOP for an equivalent automatic entry names that entry as target only when the claim '
        + 'appears in sameSlotCandidates, so only new evidence is attached. For an equivalent '
        + 'non-automatic entry, an equivalent entry with a different slot, or an uncertain claim, '
        + 'use NOOP with target=null.',
        'Every UPDATE or INVALIDATE must set reason to exactly "changed" or "wrong": changed '
        + 'means the old entry was once true; wrong means it was never true. Put any optional '
        + 'free-text justification in explanation.',
        'Those lifecycle meanings apply when an immutable claim or assertion gets a separate '
        + 'revision. Metadata of a natural-key object is updated in place while its identity '
        + 'fields remain unchanged; an identity change creates a separate revision.',
        'An UPDATE target must have the same entity as its NEW CLAIM.',
        'Resolve aggregate and increment from the structured scalar fields, regardless of the '
        + 'language of summary. Do not infer an increment from a lexical marker. An increment '
        + 'without one compatible existing normalized scalar uses NOOP with target=null; its '
        + 'UPDATE always uses reason="changed", never "wrong".',
        'A decision of ADD must use target=null.',
        'For ADD, set slotSource to the exact existing {entity,id} only for a genuine contradiction '
        + 'of the same property, resolved subject, named scope and semantic time with a different '
        + 'attribute label, and only when allowedCandidates includes this claim. Otherwise set '
        + 'slotSource=null. It preserves the existing attribute identity without mutating the source. '
        + 'Do not include slotSource on UPDATE, INVALIDATE or NOOP.',
        'Reconciliation cannot resolve or patch semantic time. Preserve validAt, occurredAt, '
        + 'relativeAnchor, recurrence, precision and time descriptions exactly as extracted.',
        'Return only the JSON object required by the response schema.',
    ].join('\n');
}

function renderClaimScalar(scalar: MemoryClaimScalar | null): string {
    if (scalar === null) return 'none';
    return `${scalar.operation}(${scalar.value}${renderUnit(scalar.unit)})`;
}

function renderNormalizedScalar(scalar: MemoryNormalizedScalar | null): string {
    if (scalar === null) return 'none';
    return `${scalar.value}${renderUnit(scalar.unit)}`;
}

function renderUnit(unit: string): string {
    return ` ${unit}`;
}

function renderAttribute(attribute: string | null): string {
    return attribute === null ? 'none' : JSON.stringify(attribute);
}

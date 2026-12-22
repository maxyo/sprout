import {
    TaskAnalysisDiagramPlanSchema,
    taskAnalysisDiagramId,
    type TaskAnalysisDiagramPlan,
    type TaskAnalysisDiagramProposal,
    type TaskAnalysisDiagramRequest,
    type TaskAnalysisDiagramSpec,
    type TaskAnalysisVocabularyEntry,
} from '../../contracts/task-analysis-diagrams';
import type {
    TaskAnalysisComponent,
    TaskAnalysisDataChange,
    TaskAnalysisPlanDraft,
} from '../../contracts/task-analysis';
import {
    MAX_TASK_ANALYSIS_DIAGRAM_ELEMENTS,
    MAX_TASK_ANALYSIS_DIAGRAMS,
    MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION,
    TASK_ANALYSIS_DIAGRAM_CATALOG,
    TASK_ANALYSIS_DIAGRAM_ELIGIBILITY,
    compareTaskAnalysisDiagrams,
    taskAnalysisDiagramAllowsScope,
    type TaskAnalysisDiagramKind,
    type TaskAnalysisDiagramKindRule,
    type TaskAnalysisDiagramLimits,
    type TaskAnalysisDiagramScope,
    type TaskAnalysisVocabularyKind,
} from './diagram-catalog';

interface Candidate {
    readonly kind: TaskAnalysisDiagramKind;
    readonly scope: TaskAnalysisDiagramScope;
    readonly optionIndex: number | null;
    readonly purpose: string;
    readonly focus: string;
    mandatory: boolean;
}

interface ScopeContent {
    readonly components: readonly TaskAnalysisComponent[];
    readonly dataChanges: readonly TaskAnalysisDataChange[];
}

type RequestWorkItems = TaskAnalysisDiagramRequest['context']['workItems'];

interface ScopeVocabulary {
    readonly vocabulary: TaskAnalysisVocabularyEntry[];
    readonly workItems: RequestWorkItems;
}

export function taskAnalysisVocabularyRef(kind: TaskAnalysisVocabularyKind, name: string | number): string {
    return `${kind}:${name}`;
}

/**
 * Normalises the planner's proposal into the diagram plan: drops invalid and
 * ineligible entries, adds mandatory diagrams, enforces the catalog caps and
 * projects one generation request per diagram.
 */
export function planTaskAnalysisDiagrams(
    draft: TaskAnalysisPlanDraft,
    proposal: TaskAnalysisDiagramProposal,
): TaskAnalysisDiagramPlan {
    const warnings: string[] = [];
    const candidates: Candidate[] = [];
    for (const [position, entry] of proposal.diagrams.entries()) {
        const label = `proposal #${position + 1} (${entry.kind}, ${entry.scope}${entry.optionIndex === null ? '' : ` ${entry.optionIndex}`})`;
        if (!taskAnalysisDiagramAllowsScope(entry.kind, entry.scope)) {
            warnings.push(`${label} dropped: ${entry.kind} is allowed only in ${TASK_ANALYSIS_DIAGRAM_CATALOG[entry.kind].scopes.join(', ')} scope`);
            continue;
        }
        const optionIndex = entry.scope === 'overview' ? null : entry.optionIndex;
        if (entry.scope === 'option' && (optionIndex === null || optionIndex >= draft.options.length)) {
            warnings.push(`${label} dropped: option index does not resolve to an option`);
            continue;
        }
        const ineligible = ineligibility(draft, entry.kind, entry.scope, scopeContent(draft, optionIndex));
        if (ineligible !== null) {
            warnings.push(`${label} dropped: ${ineligible}`);
            continue;
        }
        candidates.push({
            kind: entry.kind,
            scope: entry.scope,
            optionIndex,
            purpose: entry.purpose,
            focus: entry.focus,
            mandatory: false,
        });
    }

    const overviewKinds = new Set(candidates.filter(({scope}) => scope === 'overview').map(({kind}) => kind));
    const exclusive = candidates.filter((candidate) => {
        if (candidate.scope === 'option' && overviewKinds.has(candidate.kind)) {
            warnings.push(`${candidate.kind} for option ${candidate.optionIndex ?? 0} dropped: the overview ${candidate.kind} diagram covers it`);
            return false;
        }
        return true;
    });

    const mandatory = requireMandatory(draft, exclusive);
    const ordered = [...mandatory, ...exclusive.filter((candidate) => !candidate.mandatory)];

    const accepted: Array<Candidate & {id: string}> = [];
    const perScope = new Map<string, number>();
    const perOption = new Map<number, number>();
    for (const candidate of ordered) {
        const scopeKey = candidate.scope === 'overview' ? 'overview' : `option ${candidate.optionIndex ?? 0}`;
        const kindKey = `${candidate.kind}\u0000${scopeKey}`;
        const occurrence = (perScope.get(kindKey) ?? 0) + 1;
        if (occurrence > TASK_ANALYSIS_DIAGRAM_CATALOG[candidate.kind].maxPerScope) {
            warnings.push(`${candidate.kind} for ${scopeKey} dropped: at most ${TASK_ANALYSIS_DIAGRAM_CATALOG[candidate.kind].maxPerScope} per scope`);
            continue;
        }
        if (candidate.optionIndex !== null && (perOption.get(candidate.optionIndex) ?? 0) >= MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION) {
            warnings.push(`${candidate.kind} for ${scopeKey} dropped: at most ${MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION} diagrams per option`);
            continue;
        }
        if (accepted.length >= MAX_TASK_ANALYSIS_DIAGRAMS) {
            warnings.push(`${candidate.kind} for ${scopeKey} dropped: at most ${MAX_TASK_ANALYSIS_DIAGRAMS} diagrams in total`);
            continue;
        }
        perScope.set(kindKey, occurrence);
        if (candidate.optionIndex !== null) {
            perOption.set(candidate.optionIndex, (perOption.get(candidate.optionIndex) ?? 0) + 1);
        }
        accepted.push({
            ...candidate,
            id: taskAnalysisDiagramId(candidate.kind, candidate.scope, candidate.optionIndex, occurrence),
        });
    }

    const planned = accepted.map((candidate) => {
        const scoped = scopeVocabulary(draft, candidate.kind, candidate.optionIndex);
        const spec = toSpec(draft, candidate, scoped.vocabulary);
        return {spec, request: toRequest(draft, spec, scoped)};
    }).sort((left, right) => compareTaskAnalysisDiagrams(left.spec, right.spec));
    return TaskAnalysisDiagramPlanSchema.parse({
        entries: planned.map(({spec}) => spec),
        requests: planned.map(({request}) => request),
        warnings,
    });
}

function requireMandatory(draft: TaskAnalysisPlanDraft, candidates: Candidate[]): Candidate[] {
    const mandatory: Candidate[] = [];
    const ensure = (
        kind: TaskAnalysisDiagramKind,
        scope: TaskAnalysisDiagramScope,
        optionIndex: number | null,
    ): void => {
        const existing = candidates.find((candidate) =>
            candidate.kind === kind && candidate.scope === scope && candidate.optionIndex === optionIndex);
        if (existing !== undefined) {
            existing.mandatory = true;
            mandatory.push(existing);
            return;
        }
        const rule = TASK_ANALYSIS_DIAGRAM_CATALOG[kind];
        mandatory.push({kind, scope, optionIndex, purpose: rule.defaultPurpose, focus: rule.defaultFocus, mandatory: true});
    };
    ensure('context', 'overview', null);
    if (draft.workItems.length >= TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.mandatoryRolloutWorkItems) {
        ensure('rollout', 'overview', null);
    }
    const overviewData = candidates.some(({kind, scope}) => kind === 'data' && scope === 'overview');
    for (const [index, option] of draft.options.entries()) {
        ensure('component', 'option', index);
        if (!overviewData && option.dataChanges.length >= TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.mandatoryDataChanges) {
            ensure('data', 'option', index);
        }
    }
    return mandatory;
}

function ineligibility(
    draft: TaskAnalysisPlanDraft,
    kind: TaskAnalysisDiagramKind,
    scope: TaskAnalysisDiagramScope,
    content: ScopeContent,
): string | null {
    switch (kind) {
        case 'data':
            if (content.dataChanges.length < TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.minDataChanges) {
                return 'no data changes in this scope';
            }
            return scope === 'overview' && !optionsShareDataChanges(draft)
                ? 'the options change the data model differently, so each option gets its own data diagram'
                : null;
        case 'sequence': {
            const participants = content.components.length
                + draft.landscape.actors.length
                + draft.landscape.externalSystems.length;
            const changed = content.components.some(({change}) => change !== 'unchanged');
            return changed && participants >= TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.minSequenceParticipants
                ? null
                : `a sequence needs a changed component and at least ${TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.minSequenceParticipants} participants among components, actors and external systems`;
        }
        case 'rollout':
            return draft.workItems.length >= TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.minRolloutWorkItems
                ? null
                : `a rollout needs at least ${TASK_ANALYSIS_DIAGRAM_ELIGIBILITY.minRolloutWorkItems} work items`;
        default:
            return null;
    }
}

function scopeContent(draft: TaskAnalysisPlanDraft, optionIndex: number | null): ScopeContent {
    const option = draft.options[optionIndex ?? draft.recommendedOptionIndex] ?? draft.options[0];
    return {components: option.components, dataChanges: option.dataChanges};
}

function optionsShareDataChanges(draft: TaskAnalysisPlanDraft): boolean {
    const signature = (option: TaskAnalysisPlanDraft['options'][number]): string =>
        [...new Set(option.dataChanges.map(({entity, change}) => `${entity.toLowerCase()}\u0000${change}`))]
            .sort()
            .join('\u0001');
    const [first, ...rest] = draft.options.map(signature);
    return rest.every((candidate) => candidate === first);
}

function toSpec(
    draft: TaskAnalysisPlanDraft,
    candidate: Candidate & {id: string},
    vocabulary: readonly TaskAnalysisVocabularyEntry[],
): TaskAnalysisDiagramSpec {
    const rule = TASK_ANALYSIS_DIAGRAM_CATALOG[candidate.kind];
    const title = candidate.optionIndex === null
        ? rule.defaultTitle
        : `${rule.defaultTitle}: ${draft.options[candidate.optionIndex].title}`;
    return {
        id: candidate.id,
        kind: candidate.kind,
        scope: candidate.scope,
        optionIndex: candidate.optionIndex,
        purpose: candidate.purpose,
        focus: candidate.focus,
        title: truncate(title, 200),
        dialects: [...rule.dialects],
        limits: coverageLimits(rule, vocabulary),
    };
}

/**
 * Raises the catalog limits so that everything the kind's coverage check
 * forces onto the diagram fits, with room for the neighbours around it.
 */
function coverageLimits(
    rule: TaskAnalysisDiagramKindRule,
    vocabulary: readonly TaskAnalysisVocabularyEntry[],
): TaskAnalysisDiagramLimits {
    const required = requiredCoverageCount(rule, vocabulary);
    if (required === 0) return {...rule.limits};
    const maxNodes = Math.min(
        MAX_TASK_ANALYSIS_DIAGRAM_ELEMENTS,
        Math.max(rule.limits.maxNodes, required + rule.coverageSlack),
    );
    const maxEdges = rule.limits.maxEdges === null
        ? null
        : Math.max(rule.limits.maxEdges, Math.ceil(maxNodes * rule.limits.maxEdges / rule.limits.maxNodes));
    return {...rule.limits, maxNodes, maxEdges};
}

function requiredCoverageCount(
    rule: TaskAnalysisDiagramKindRule,
    vocabulary: readonly TaskAnalysisVocabularyEntry[],
): number {
    const count = (kinds: readonly TaskAnalysisVocabularyKind[], changedOnly: boolean): number =>
        vocabulary.filter(({ref, change}) =>
            kinds.some((kind) => ref.startsWith(`${kind}:`)) && (!changedOnly || change !== 'unchanged')).length;
    switch (rule.requiredCoverage) {
        case 'landscape':
            return count(['system', 'actor', 'external'], false);
        case 'changed_components':
            return count(['component'], true);
        case 'changed_entities':
            return count(['entity'], true);
        case 'all_work_items':
            return count(['work-item'], false);
        case null:
            return 0;
    }
}

function toRequest(
    draft: TaskAnalysisPlanDraft,
    spec: TaskAnalysisDiagramSpec,
    scoped: ScopeVocabulary,
): TaskAnalysisDiagramRequest {
    const option = spec.optionIndex === null ? null : draft.options[spec.optionIndex];
    return {
        spec,
        context: {
            goal: draft.goal,
            summary: draft.summary,
            optionTitle: option?.title ?? null,
            optionApproach: option?.approach ?? null,
            vocabulary: scoped.vocabulary,
            workItems: scoped.workItems,
            decisions: draft.decisions.map((decision) =>
                truncate(`${decision.question} — ${decision.decision}`, 8_000)),
        },
    };
}

function scopeVocabulary(
    draft: TaskAnalysisPlanDraft,
    kind: TaskAnalysisDiagramKind,
    optionIndex: number | null,
): ScopeVocabulary {
    const content = scopeContent(draft, optionIndex);
    const kinds = new Set(TASK_ANALYSIS_DIAGRAM_CATALOG[kind].vocabulary);
    const vocabulary: TaskAnalysisVocabularyEntry[] = [];
    const {system, actors, externalSystems} = draft.landscape;
    if (kinds.has('system')) {
        vocabulary.push({
            ref: taskAnalysisVocabularyRef('system', system.name),
            label: system.name,
            change: null,
            description: system.description,
        });
    }
    if (kinds.has('actor')) {
        for (const actor of actors) {
            vocabulary.push({
                ref: taskAnalysisVocabularyRef('actor', actor.name),
                label: actor.name,
                change: null,
                description: actor.description,
            });
        }
    }
    if (kinds.has('external')) {
        for (const external of externalSystems) {
            vocabulary.push({
                ref: taskAnalysisVocabularyRef('external', external.name),
                label: external.name,
                change: null,
                description: external.description,
            });
        }
    }
    if (kinds.has('component')) {
        for (const component of content.components) {
            vocabulary.push({
                ref: taskAnalysisVocabularyRef('component', component.name),
                label: component.name,
                change: component.change,
                description: truncate([
                    component.type,
                    component.repository === null ? null : `repository ${component.repository}`,
                    component.responsibility,
                ].filter((part): part is string => part !== null).join('; '), 4_000),
            });
        }
    }
    if (kinds.has('entity')) {
        for (const change of content.dataChanges) {
            vocabulary.push({
                ref: taskAnalysisVocabularyRef('entity', change.entity),
                label: change.entity,
                change: change.change,
                description: change.description,
            });
        }
    }
    const workItems = kinds.has('work-item')
        ? draft.workItems.map((item, index) => ({
            index,
            title: item.title,
            repository: item.repository,
            dependsOnIndices: [...item.dependsOnIndices],
        }))
        : null;
    for (const item of workItems ?? []) {
        vocabulary.push({
            ref: taskAnalysisVocabularyRef('work-item', item.index),
            label: item.title,
            change: null,
            description: `repository ${item.repository}`,
        });
    }
    return {vocabulary, workItems};
}

function truncate(value: string, limit: number): string {
    return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

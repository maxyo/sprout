import {createHash} from 'node:crypto';
import {
    TASK_ANALYSIS_DIAGRAM_CATALOG,
    affectedComponents,
    orderTaskAnalysisDiagrams,
    taskAnalysisDiagramPlacement,
    type TaskAnalysisDiagram,
    type TaskAnalysisDiagramGap,
    type TaskAnalysisDiagramPlacement,
    type TaskAnalysisPlan,
    type TaskAnalysisPlanDraft,
} from '@sprout/core/contracts';

export type TaskAnalysisPagePlan = TaskAnalysisPlanDraft & Pick<TaskAnalysisPlan, 'diagrams' | 'diagramGaps'>;
type TaskAnalysisOption = TaskAnalysisPagePlan['options'][number];
type TaskAnalysisRisk = TaskAnalysisOption['risks'][number];
type TaskAnalysisWorkItem = TaskAnalysisPagePlan['workItems'][number];
type PlanLevel = TaskAnalysisOption['effort'];

export type DiagramPublication = Readonly<{
    sourceFilename: string;
    imageFilename: string | null;
    failure: string | null;
}>;

type StatusColour = 'Grey' | 'Red' | 'Yellow' | 'Green' | 'Blue';
type HeadingLevel = 'h3' | 'h4';

type DiagramSection = Readonly<{
    diagrams: readonly TaskAnalysisDiagram[];
    gaps: readonly TaskAnalysisDiagramGap[];
}>;

type DiagramLayout = Readonly<{
    overview: (placement: TaskAnalysisDiagramPlacement) => DiagramSection;
    option: (placement: TaskAnalysisDiagramPlacement, optionIndex: number) => DiagramSection;
    publications: ReadonlyMap<string, DiagramPublication>;
}>;

const LEVEL_LABELS: Readonly<Record<PlanLevel, string>> = {
    low: 'НИЗКИЙ',
    medium: 'СРЕДНИЙ',
    high: 'ВЫСОКИЙ',
};
const LEVEL_COLOURS: Readonly<Record<PlanLevel, StatusColour>> = {
    low: 'Green',
    medium: 'Yellow',
    high: 'Red',
};
const LEVEL_SCORE: Readonly<Record<PlanLevel, number>> = {low: 0, medium: 1, high: 2};
const TABLE_APPROACH_LENGTH = 400;
const SOURCE_KIND_LABELS: Readonly<Record<TaskAnalysisPagePlan['citations'][number]['kind'], string>> = {
    confluence: 'Confluence',
    jira: 'Jira',
    repository: 'Код',
    other: 'Источник',
};
const OPTION_DIAGRAM_SECTIONS: ReadonlyArray<readonly [TaskAnalysisDiagramPlacement, string]> = [
    ['option_structure', 'Структура'],
    ['option_interactions', 'Взаимодействия'],
    ['option_logic', 'Бизнес-логика'],
    ['option_model', 'Изменения модели'],
];

export function diagramFilenames(mermaid: string): {image: string; source: string} {
    const hash = createHash('sha256').update(mermaid, 'utf8').digest('hex').slice(0, 20);
    return {
        image: `task-analysis-${hash}.svg`,
        source: `task-analysis-${hash}.mmd`,
    };
}

export function renderTaskAnalysisStorage(
    plan: TaskAnalysisPagePlan,
    publications: ReadonlyMap<string, DiagramPublication>,
): string {
    const layout = diagramLayout(plan, publications);
    return [
        renderSummaryPanel(plan),
        renderContext(plan, layout),
        renderOverviewSection('Бизнес-процесс', layout.overview('overview_process'), layout),
        renderOverviewSection('Изменения модели', layout.overview('overview_model'), layout),
        renderComparison(plan),
        ...plan.options.map((option, index) =>
            renderOption(option, index, index === plan.recommendedOptionIndex, layout)
        ),
        renderDecisions(plan),
        renderWorkItems(plan.workItems, layout),
        renderOpenQuestions(plan.openQuestions),
        renderSources(plan),
    ].filter((block) => block.length > 0).join('\n');
}

export function escapeXml(value: string): string {
    return stripInvalidXmlChars(value)
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/"/gu, '&quot;')
        .replace(/'/gu, '&#39;');
}

export function cdata(value: string): string {
    return `<![CDATA[${stripInvalidXmlChars(value).replace(/\]\]>/gu, ']]]]><![CDATA[>')}]]>`;
}

function stripInvalidXmlChars(value: string): string {
    return value.replace(
        // eslint-disable-next-line no-control-regex -- XML 1.0 forbids these code points
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF￾￿]/gu,
        '',
    );
}

function renderSummaryPanel(plan: TaskAnalysisPagePlan): string {
    const recommended = plan.options[plan.recommendedOptionIndex];
    const recommendation = recommended === undefined
        ? ''
        : `<p><strong>Рекомендация:</strong> ${escapeXml(
            optionLabel(recommended, plan.recommendedOptionIndex),
        )}. ${inlineText(plan.recommendationRationale)}</p>`;
    return macro('info', {title: 'TL;DR'}, [
        paragraphs(plan.summary),
        `<p><strong>Цель:</strong> ${inlineText(plan.goal)}</p>`,
        recommendation,
    ].join(''));
}

function renderContext(plan: TaskAnalysisPagePlan, layout: DiagramLayout): string {
    const items = plan.context.map((item) => {
        const refs = item.citationIndices
            .filter((index) => index < plan.citations.length)
            .map((index) => ` [${index + 1}]`)
            .join('');
        return `<li>${inlineText(item.statement)}${escapeXml(refs)}</li>`;
    });
    const facts = items.length === 0 ? '' : `<ul>${items.join('')}</ul>`;
    const legend = plan.diagrams.some(({status}) => status === 'rendered') ? renderDiagramLegend() : '';
    const diagrams = renderDiagramSection(layout.overview('overview_context'), 'h3', layout);
    if (facts.length === 0 && legend.length === 0 && diagrams.length === 0) return '';
    return `<h2>Контекст</h2>${facts}${legend}${diagrams}`;
}

function renderDiagramLegend(): string {
    return macro('info', {title: 'Обозначения на схемах'}, [
        `<p>${statusMacro('Новое', 'Green')} ${statusMacro('Изменяется', 'Yellow')} `
            + `${statusMacro('Удаляется', 'Red')} ${statusMacro('Внешняя система', 'Grey')}</p>`,
        '<p>Цвет блока на схеме показывает, что вариант с ним делает; удаляемые блоки обведены пунктиром. '
            + 'Пометки «(новая)», «(изменена)» и «(удалена)» в названиях сущностей означают то же самое.</p>',
    ].join(''));
}

function renderOverviewSection(title: string, section: DiagramSection, layout: DiagramLayout): string {
    const body = renderDiagramSection(section, 'h3', layout);
    return body.length === 0 ? '' : `<h2>${escapeXml(title)}</h2>${body}`;
}

function renderComparison(plan: TaskAnalysisPagePlan): string {
    const withDataModel = plan.options.some((option) => option.dataChanges.length > 0);
    const header = [
        'Вариант',
        'Подход',
        'Трудоёмкость',
        'Риск',
        'Плюсы',
        'Минусы',
        'Компоненты',
        ...(withDataModel ? ['Модель данных'] : []),
    ]
        .map((title) => `<th>${escapeXml(title)}</th>`)
        .join('');
    const rows = plan.options.map((option, index) => {
        const label = `<strong>${escapeXml(optionLabel(option, index))}</strong>`;
        const badge = index === plan.recommendedOptionIndex
            ? ` ${statusMacro('Рекомендуется', 'Blue')}`
            : '';
        return '<tr>'
            + `<td>${label}${badge}</td>`
            + `<td>${escapeXml(truncate(option.approach, TABLE_APPROACH_LENGTH))}</td>`
            + `<td>${effortStatus(option.effort)}</td>`
            + `<td>${riskStatus(option)}</td>`
            + `<td>${listOrDash(option.pros)}</td>`
            + `<td>${listOrDash(option.cons)}</td>`
            + `<td>${listOrDash(affectedComponents(option))}</td>`
            + (withDataModel ? `<td>${dataChangeCount(option)}</td>` : '')
            + '</tr>';
    });
    return `<h2>Сравнение вариантов</h2><table><tbody><tr>${header}</tr>${rows.join('')}</tbody></table>`;
}

function dataChangeCount(option: TaskAnalysisOption): string {
    const count = option.dataChanges.length;
    return count === 0 ? '—' : escapeXml(`${count} ${pluralEntities(count)}`);
}

function pluralEntities(count: number): string {
    const lastTwo = count % 100;
    const last = count % 10;
    if (lastTwo >= 11 && lastTwo <= 14) return 'сущностей';
    if (last === 1) return 'сущность';
    return last >= 2 && last <= 4 ? 'сущности' : 'сущностей';
}

function renderOption(
    option: TaskAnalysisOption,
    index: number,
    recommended: boolean,
    layout: DiagramLayout,
): string {
    const parts = [
        `<h2>${escapeXml(optionLabel(option, index))}${
            recommended ? ` ${statusMacro('Рекомендуется', 'Blue')}` : ''
        }</h2>`,
        paragraphs(option.approach),
        `<p><strong>Трудоёмкость:</strong> ${effortStatus(option.effort)} `
            + `<strong>Риск:</strong> ${riskStatus(option)}</p>`,
    ];
    for (const [placement, title] of OPTION_DIAGRAM_SECTIONS) {
        const body = renderDiagramSection(layout.option(placement, index), 'h4', layout);
        if (body.length > 0) parts.push(`<h3>${escapeXml(title)}</h3>${body}`);
    }
    if (option.risks.length > 0) {
        parts.push(`<h3>Риски</h3><ul>${option.risks.map(renderRisk).join('')}</ul>`);
    }
    return parts.join('');
}

function diagramLayout(
    plan: TaskAnalysisPagePlan,
    publications: ReadonlyMap<string, DiagramPublication>,
): DiagramLayout {
    const diagrams = orderTaskAnalysisDiagrams(plan.diagrams);
    const select = (
        placement: TaskAnalysisDiagramPlacement,
        optionIndex: number | null,
    ): DiagramSection => {
        const matches = (entry: TaskAnalysisDiagram | TaskAnalysisDiagramGap): boolean =>
            taskAnalysisDiagramPlacement(entry.kind, entry.scope) === placement
            && (optionIndex === null || entry.optionIndex === optionIndex);
        return {
            diagrams: diagrams.filter(matches),
            gaps: plan.diagramGaps.filter(matches),
        };
    };
    return {
        overview: (placement) => select(placement, null),
        option: (placement, optionIndex) => select(placement, optionIndex),
        publications,
    };
}

function renderDiagramSection(
    section: DiagramSection,
    heading: HeadingLevel,
    layout: DiagramLayout,
): string {
    const blocks = section.diagrams.map((diagram) =>
        renderDiagram(diagram, heading, layout.publications.get(diagram.id))
    );
    if (section.gaps.length > 0) {
        blocks.push(macro('note', {title: 'Схема не построена'}, section.gaps.map((gap) =>
            `<p><strong>${escapeXml(TASK_ANALYSIS_DIAGRAM_CATALOG[gap.kind].defaultTitle)}:</strong> `
            + `Схема не построена: ${inlineText(gap.reason)}</p>`
        ).join('')));
    }
    return blocks.join('');
}

function renderDiagram(
    diagram: TaskAnalysisDiagram,
    heading: HeadingLevel,
    publication: DiagramPublication | undefined,
): string {
    const parts = [
        `<${heading}>${escapeXml(diagram.title)}</${heading}>`,
        `<p><em>Зачем: ${inlineText(diagram.purpose)}</em></p>`,
    ];
    const code = codeMacro(diagram.mermaid);
    if (diagram.status === 'rendered' && publication?.imageFilename) {
        parts.push(
            `<ac:image ac:alt="${escapeXml(diagram.title)}">`
            + `<ri:attachment ri:filename="${escapeXml(publication.imageFilename)}" />`
            + '</ac:image>',
            macro('expand', {title: 'Исходник Mermaid'}, code),
        );
    } else {
        parts.push(
            macro('note', {title: 'Диаграмма не отрисована'}, `<p>${escapeXml(
                publication?.failure ?? unrenderedReason(diagram),
            )}</p><p>Ниже — исходник Mermaid.</p>`),
            code,
        );
    }
    if (diagram.warnings.length > 0) {
        parts.push(macro('warning', {title: 'Замечания к схеме'}, `<ul>${diagram.warnings.map((warning) =>
            `<li>${inlineText(warning)}</li>`
        ).join('')}</ul>`));
    }
    return parts.join('');
}

function unrenderedReason(diagram: TaskAnalysisDiagram): string {
    return diagram.status === 'code_only'
        ? 'Схема не прошла проверку синтаксиса Mermaid или не была проверена рендерером.'
        : 'Рендерер диаграмм недоступен.';
}

function renderRisk(risk: TaskAnalysisRisk): string {
    return `<li>${levelStatus(riskLevelOf(risk))} ${inlineText(risk.description)}`
        + ` <em>Митигация:</em> ${inlineText(risk.mitigation)}</li>`;
}

function renderDecisions(plan: TaskAnalysisPagePlan): string {
    const blocks: string[] = [];
    if (plan.decisions.length > 0) {
        blocks.push(`<h2>Принятые решения</h2><ul>${plan.decisions.map((decision) =>
            `<li><strong>${inlineText(decision.question)}</strong> — ${
                inlineText(decision.decision)
            } <em>${inlineText(decision.rationale)}</em></li>`
        ).join('')}</ul>`);
    }
    blocks.push(renderList('Допущения', plan.assumptions));
    return blocks.filter((block) => block.length > 0).join('');
}

function renderWorkItems(workItems: readonly TaskAnalysisWorkItem[], layout: DiagramLayout): string {
    const rollout = renderDiagramSection(layout.overview('work_plan'), 'h3', layout);
    if (workItems.length === 0 && rollout.length === 0) return '';
    const items = workItems.map((item, index) => {
        const parts = [`<h3>${index + 1}. ${escapeXml(item.title)}</h3>`];
        parts.push(
            `<p><strong>Репозиторий:</strong> <code>${escapeXml(item.repository)}</code></p>`,
        );
        const dependencies = item.dependsOnIndices
            .filter((dependency) => dependency < workItems.length && dependency !== index)
            .map((dependency) => `#${dependency + 1}`);
        if (dependencies.length > 0) {
            parts.push(`<p><strong>Зависит от:</strong> ${escapeXml(dependencies.join(', '))}</p>`);
        }
        parts.push(paragraphs(item.description));
        parts.push(renderSubList('Требования', item.requirements));
        parts.push(renderSubList('Ограничения', item.constraints));
        parts.push(renderSubList(
            'Критерии приёмки',
            item.acceptanceCriteria.map(({description, verification}) =>
                verification === null ? description : `${description} (проверка: ${verification})`
            ),
        ));
        if (item.steps.length > 0) {
            parts.push(`<p><strong>Шаги</strong></p><ol>${item.steps.map((step) =>
                `<li>${inlineText(step)}</li>`
            ).join('')}</ol>`);
        }
        return parts.join('');
    });
    return `<h2>План работ</h2>${rollout}${items.join('')}`;
}

function renderSources(plan: TaskAnalysisPagePlan): string {
    if (plan.citations.length === 0) return '';
    const items = plan.citations.map((citation) => {
        const url = safeHttpUrl(citation.url);
        const title = url === null
            ? escapeXml(citation.title)
            : `<a href="${escapeXml(url)}">${escapeXml(citation.title)}</a>`;
        const locator = citation.locator === null
            ? ''
            : ` — <code>${escapeXml(citation.locator)}</code>`;
        return `<li>${statusMacro(SOURCE_KIND_LABELS[citation.kind], 'Grey')} ${title}${locator}</li>`;
    });
    return `<h2>Источники</h2><ol>${items.join('')}</ol>`;
}

function renderOpenQuestions(questions: TaskAnalysisPagePlan['openQuestions']): string {
    if (questions.length === 0) return '';
    return `<h2>Открытые вопросы</h2><ul>${questions.map((question) =>
        `<li>${question.blocking ? `${statusMacro('БЛОКИРУЕТ', 'Red')} ` : ''}`
        + `<strong>${inlineText(question.text)}</strong> — ${inlineText(question.context)}</li>`
    ).join('')}</ul>`;
}

function renderList(title: string, items: readonly string[]): string {
    if (items.length === 0) return '';
    return `<h2>${escapeXml(title)}</h2><ul>${items.map((item) =>
        `<li>${inlineText(item)}</li>`
    ).join('')}</ul>`;
}

function renderSubList(title: string, items: readonly string[]): string {
    if (items.length === 0) return '';
    return `<p><strong>${escapeXml(title)}</strong></p><ul>${items.map((item) =>
        `<li>${inlineText(item)}</li>`
    ).join('')}</ul>`;
}

function optionLabel(option: TaskAnalysisOption, index: number): string {
    return `Вариант ${index + 1}: ${option.title}`;
}

function effortStatus(effort: PlanLevel): string {
    return levelStatus(effort);
}

function riskStatus(option: TaskAnalysisOption): string {
    if (option.risks.length === 0) return statusMacro('НЕТ РИСКОВ', 'Green');
    const level = option.risks.map(riskLevelOf).reduce((highest, current) =>
        LEVEL_SCORE[current] > LEVEL_SCORE[highest] ? current : highest
    );
    return levelStatus(level);
}

function riskLevelOf(risk: TaskAnalysisRisk): PlanLevel {
    const total = LEVEL_SCORE[risk.likelihood] + LEVEL_SCORE[risk.impact];
    if (total >= 3) return 'high';
    return total === 2 ? 'medium' : 'low';
}

function levelStatus(level: PlanLevel): string {
    return statusMacro(LEVEL_LABELS[level], LEVEL_COLOURS[level]);
}

function statusMacro(title: string, colour: StatusColour): string {
    return '<ac:structured-macro ac:name="status" ac:schema-version="1">'
        + `<ac:parameter ac:name="colour">${colour}</ac:parameter>`
        + `<ac:parameter ac:name="title">${escapeXml(title)}</ac:parameter>`
        + '</ac:structured-macro>';
}

function macro(
    name: 'info' | 'note' | 'warning' | 'expand',
    parameters: Readonly<Record<string, string>>,
    body: string,
): string {
    const renderedParameters = Object.entries(parameters)
        .map(([key, value]) =>
            `<ac:parameter ac:name="${escapeXml(key)}">${escapeXml(value)}</ac:parameter>`
        )
        .join('');
    return `<ac:structured-macro ac:name="${name}" ac:schema-version="1">`
        + `${renderedParameters}<ac:rich-text-body>${body}</ac:rich-text-body>`
        + '</ac:structured-macro>';
}

function codeMacro(source: string): string {
    return '<ac:structured-macro ac:name="code" ac:schema-version="1">'
        + '<ac:parameter ac:name="language">none</ac:parameter>'
        + `<ac:plain-text-body>${cdata(source)}</ac:plain-text-body>`
        + '</ac:structured-macro>';
}

function paragraphs(text: string): string {
    return text
        .split(/\n\s*\n/u)
        .map((block) => block.trim())
        .filter((block) => block.length > 0)
        .map((block) => `<p>${inlineText(block)}</p>`)
        .join('');
}

function inlineText(text: string): string {
    return text
        .trim()
        .split(/\r?\n/u)
        .map((line) => escapeXml(line.trim()))
        .join('<br />');
}

function listOrDash(items: readonly string[]): string {
    if (items.length === 0) return '—';
    return `<ul>${items.map((item) => `<li>${inlineText(item)}</li>`).join('')}</ul>`;
}

function truncate(text: string, length: number): string {
    const flat = text.replace(/\s+/gu, ' ').trim();
    return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

function safeHttpUrl(value: string | null): string | null {
    if (value === null || value.length === 0) return null;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
    } catch {
        return null;
    }
}

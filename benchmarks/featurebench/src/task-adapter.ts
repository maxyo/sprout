import {createHash} from 'node:crypto';
import type {FeatureBenchInstance, SproutTask} from './contracts';

const MAX_STATEMENT_LENGTH = 32_768;
const MAX_DOCUMENT_LENGTH = 200_000;
const MAX_ITEM_LENGTH = 4_000;
const MAX_COLLECTION_ITEMS = 128;

type SectionKind = 'acceptance' | 'requirements' | 'constraints' | null;

export function featureBenchTask(instance: FeatureBenchInstance, datasetSha: string): SproutTask {
    const statement = normalizeStatement(instance.problem_statement);
    const statementView = boundedStatementView(statement);
    const namespace = `${datasetSha}:${instance.instance_id}`;
    const parsed = parseSections(statement);
    const acceptance = boundedCollection(parsed.acceptance.length > 0
        ? parsed.acceptance
        : ['Implement the complete behavior, interfaces, and compatibility requirements described in the FeatureBench problem statement.']);
    const requirements = boundedCollection(parsed.requirements);
    const constraints = boundedCollection([...parsed.constraints, ...statementView.supplements]);
    assertCollectionSize('acceptance criteria', acceptance, instance.instance_id);
    assertCollectionSize('requirements', requirements, instance.instance_id);
    assertCollectionSize('constraints', constraints, instance.instance_id);
    return {
        key: `featurebench:${instance.instance_id}`,
        title: taskTitle(statement, instance.instance_id),
        description: statementView.description,
        target: null,
        acceptanceCriteria: acceptance.map((item, index) => ({
            id: deterministicUuidV4(`${namespace}:acceptance:${index}`),
            description: item,
            verification: 'Verify with the official FeatureBench FAIL_TO_PASS and PASS_TO_PASS test harness.',
        })),
        requirements: requirements.map((text, index) => ({
            id: deterministicUuidV4(`${namespace}:requirement:${index}`),
            text,
        })),
        constraints: constraints.map((text, index) => ({
            id: deterministicUuidV4(`${namespace}:constraint:${index}`),
            text,
        })),
        decisions: [],
        dependencies: [],
        references: [],
        artifacts: [],
        openQuestions: [],
    };
}

export function featureBenchDocuments(instance: FeatureBenchInstance): Array<{
    title: string;
    url: null;
    content: string;
}> {
    const content = normalizeStatement(instance.problem_statement);
    if (content.length > MAX_DOCUMENT_LENGTH) {
        throw new Error(
            `FeatureBench task ${instance.instance_id} has a ${content.length}-character statement; `
            + `Sprout planning documents allow ${MAX_DOCUMENT_LENGTH}`,
        );
    }
    return [{
        title: `FeatureBench problem statement: ${instance.instance_id}`,
        url: null,
        content,
    }];
}

export function deterministicUuidV4(value: string): string {
    const bytes = createHash('sha256').update(value).digest().subarray(0, 16);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeStatement(value: string): string {
    return value.replace(/\r\n?/gu, '\n').trim();
}

function boundedStatementView(statement: string): {description: string; supplements: string[]} {
    if (statement.length <= MAX_STATEMENT_LENGTH) return {description: statement, supplements: []};
    const marker = '\n\n[The omitted canonical FeatureBench content is retained in the Task constraints and planning document.]\n\n';
    const budget = MAX_STATEMENT_LENGTH - marker.length;
    const startLength = Math.ceil(budget / 2);
    const endLength = Math.floor(budget / 2);
    const start = statement.slice(0, startLength);
    const end = statement.slice(statement.length - endLength);
    const omitted = statement.slice(startLength, statement.length - endLength);
    const supplementPrefixBudget = 160;
    const supplementContentBudget = MAX_ITEM_LENGTH - supplementPrefixBudget;
    const chunks = Array.from(
        {length: Math.ceil(omitted.length / supplementContentBudget)},
        (_, index) => omitted.slice(index * supplementContentBudget, (index + 1) * supplementContentBudget),
    );
    const supplements = chunks.map((content, index) =>
        `Canonical FeatureBench statement supplement ${index + 1}/${chunks.length}; `
        + `this is required specification content omitted from Task.description only because of its size limit:\n${content}`
    );
    return {description: `${start}${marker}${end}`, supplements};
}

function taskTitle(statement: string, instanceId: string): string {
    const lines = statement.split('\n');
    const labeled = lines.flatMap((line): string[] => {
        const match = /^\s*\*\*(?:task statement|title)\s*:\s*(.+?)\*\*\s*$/iu.exec(line);
        return match?.[1] ? [match[1]] : [];
    }).at(0);
    const h1 = lines.find((line) => /^#\s+\S/u.test(line));
    const heading = h1 ?? lines.find((line) => /^#{1,6}\s+\S/u.test(line));
    const candidate = labeled ?? heading ?? lines.find((line) => line.trim().length > 0) ?? instanceId;
    const plain = candidate
        .replace(/^#{1,6}\s+/u, '')
        .replace(/[*_`~]/gu, '')
        .trim();
    if (plain.length <= 300) return plain;
    return `${plain.slice(0, 299).trimEnd()}…`;
}

function parseSections(statement: string): Record<Exclude<SectionKind, null>, string[]> {
    const collected: Record<Exclude<SectionKind, null>, string[]> = {
        acceptance: [],
        requirements: [],
        constraints: [],
    };
    let section: SectionKind = null;
    let structuredPreambleComplete = false;
    let body: string[] = [];
    const flush = (): void => {
        if (section !== null) collected[section].push(...sectionItems(body));
        body = [];
    };
    for (const line of statement.split('\n')) {
        const match = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line)
            ?? /^\s*\*\*(.+?):?\*\*\s*:?\s*$/u.exec(line);
        if (match !== null) {
            if (isInterfaceDescriptionHeading(match[1] ?? '')) {
                flush();
                section = null;
                structuredPreambleComplete = true;
                continue;
            }
            if (structuredPreambleComplete) continue;
            const classified = classifyHeading(match[1] ?? '');
            if (classified !== null || section === null) {
                flush();
                section = classified;
            } else {
                body.push(line);
            }
            continue;
        }
        if (section !== null) body.push(line);
    }
    flush();
    return {
        acceptance: deduplicate(collected.acceptance.flatMap(splitBoundedItem)),
        requirements: deduplicate(collected.requirements.flatMap(splitBoundedItem)),
        constraints: deduplicate(collected.constraints.flatMap(splitBoundedItem)),
    };
}

function classifyHeading(raw: string): SectionKind {
    const heading = raw.toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
    if (/acceptance criteria|expected (?:behavior|behaviour|results?)|success criteria/u.test(heading)) {
        return 'acceptance';
    }
    if (/requirements?|feature description|specification|functionalit(?:y|ies)/u.test(heading)) {
        return 'requirements';
    }
    if (/constraints?|compatibility|non goals?|out of scope|key challenges?|notes?/u.test(heading)) {
        return 'constraints';
    }
    return null;
}

function isInterfaceDescriptionHeading(raw: string): boolean {
    const heading = raw.toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
    return /^interface descriptions?(?: \d+)?$/u.test(heading);
}

function sectionItems(lines: string[]): string[] {
    const listItems: string[] = [];
    let active: string[] | null = null;
    for (const line of lines) {
        const match = /^\s*(?:[-+*]|\d+[.)])\s+(.+)$/u.exec(line);
        if (match !== null) {
            if (active !== null) listItems.push(normalizeItem(active.join('\n')));
            active = [match[1] ?? ''];
            continue;
        }
        if (active !== null && (line.trim().length > 0 || /^\s+/u.test(line))) {
            active.push(line.trim());
        }
    }
    if (active !== null) listItems.push(normalizeItem(active.join('\n')));
    if (listItems.some((item) => item.length > 0)) return listItems.filter(Boolean);
    return lines
        .join('\n')
        .split(/\n\s*\n+/u)
        .map(normalizeItem)
        .filter(Boolean);
}

function normalizeItem(value: string): string {
    return value.replace(/[ \t]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim();
}

function splitBoundedItem(value: string): string[] {
    if (value.length <= MAX_ITEM_LENGTH) return [value];
    const chunks: string[] = [];
    let remaining = value;
    while (remaining.length > MAX_ITEM_LENGTH) {
        const window = remaining.slice(0, MAX_ITEM_LENGTH + 1);
        const paragraph = window.lastIndexOf('\n\n');
        const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('; '));
        const whitespace = window.lastIndexOf(' ');
        const boundary = paragraph >= 1_000
            ? paragraph
            : sentence >= 1_000
                ? sentence + 1
                : whitespace >= 1_000
                    ? whitespace
                    : MAX_ITEM_LENGTH;
        chunks.push(remaining.slice(0, boundary).trim());
        remaining = remaining.slice(boundary).trim();
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

function deduplicate(values: string[]): string[] {
    const seen = new Set<string>();
    return values.filter((value) => {
        const key = value.replace(/\s+/gu, ' ').trim();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function boundedCollection(values: string[]): string[] {
    if (values.length <= MAX_COLLECTION_ITEMS) return values;
    const packed: string[] = [];
    let current = '';
    for (const value of values) {
        const candidate = current.length === 0 ? value : `${current}\n\n${value}`;
        if (candidate.length <= MAX_ITEM_LENGTH) {
            current = candidate;
        } else {
            if (current.length > 0) packed.push(current);
            current = value;
        }
    }
    if (current.length > 0) packed.push(current);
    return packed;
}

function assertCollectionSize(label: string, values: string[], instanceId: string): void {
    if (values.length <= MAX_COLLECTION_ITEMS) return;
    throw new Error(
        `FeatureBench task ${instanceId} produced ${values.length} ${label}; `
        + `Sprout allows ${MAX_COLLECTION_ITEMS}`,
    );
}

import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {
    MemoryEvidenceRegistry,
    MemoryEvidenceRegistryEntry,
} from '../../../shared/contracts/memory-evidence';
import type {MemoryCandidate, MemoryCandidateBatch} from '../memory-candidate';
import type {MemoryFormationSourceMaterial} from './memory-formation-material';

type MessageEvidence = Extract<MemoryEvidenceRegistryEntry, {kind: 'message'}>;

type CalendarDate = Readonly<{
    year: number;
    month: number;
    day: number;
}>;

type CalendarAnchor =
    | Readonly<{kind: 'offset'; days: -1 | 0 | 1}>
    | Readonly<{
        kind: 'weekday';
        weekday: number;
        relation: 'bare' | 'this' | 'last' | 'next';
    }>;

type CalendarAnchorLexeme = Readonly<{
    text: string;
    anchor: CalendarAnchor;
}>;

type SourceAnchorOccurrence = Readonly<{
    lexeme: CalendarAnchorLexeme;
    index: number;
    end: number;
}>;

type CitedSourceMessage = Readonly<{
    evidence: MessageEvidence;
    content: string;
    occurrences: readonly SourceAnchorOccurrence[];
}>;

const ENGLISH_WEEKDAYS = [
    'sunday',
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
] as const;

const RUSSIAN_WEEKDAYS = [
    {weekday: 1, noun: 'понедельник', demonstrative: 'этот', last: 'прошлый', next: 'следующий'},
    {weekday: 2, noun: 'вторник', demonstrative: 'этот', last: 'прошлый', next: 'следующий'},
    {weekday: 3, noun: 'среду', demonstrative: 'эту', last: 'прошлую', next: 'следующую'},
    {weekday: 4, noun: 'четверг', demonstrative: 'этот', last: 'прошлый', next: 'следующий'},
    {weekday: 5, noun: 'пятницу', demonstrative: 'эту', last: 'прошлую', next: 'следующую'},
    {weekday: 6, noun: 'субботу', demonstrative: 'эту', last: 'прошлую', next: 'следующую'},
    {weekday: 0, noun: 'воскресенье', demonstrative: 'это', last: 'прошлое', next: 'следующее'},
] as const;

const CALENDAR_ANCHOR_LEXEMES = buildCalendarAnchorLexemes();
const CALENDAR_ANCHORS_BY_TEXT = new Map(
    CALENDAR_ANCHOR_LEXEMES.map((lexeme) => [lexeme.text, lexeme]),
);
const SOURCE_ANCHOR_PATTERN = new RegExp(
    `(?<![\\p{L}\\p{N}_])(${CALENDAR_ANCHOR_LEXEMES
        .map(({text}) => escapeRegex(text).replace(/ /gu, '\\s+'))
        .join('|')})(?![\\p{L}\\p{N}_])`,
    'giu',
);
const EXPLICIT_CALENDAR_PATTERN = /(?:\b(?:19|20)\d{2}\b|\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\b(?:январ[ьяею]|феврал[ьяею]|март(?:а|е|у|ом)?|апрел[ьяею]|ма[йяею]|июн[ьяею]|июл[ьяею]|август(?:а|е|у|ом)?|сентябр[ьяею]|октябр[ьяею]|ноябр[ьяею]|декабр[ьяею])\b)/iu;
const UNSUPPORTED_RELATIVE_PATTERN = /(?:\b(?:ago|earlier|later|last|next|this)\s+(?:week|month|quarter|year)\b|\b(?:week|month|quarter|year)s?\s+(?:ago|earlier|later)\b|\b(?:позавчера|послезавтра)\b|\b(?:недел(?:ю|и)|месяц(?:а|ев)?|квартал(?:а|ов)?|год(?:а|лет)?)\s+(?:назад|спустя)\b|\b(?:на|в)\s+(?:этой|этот|этом|прошлой|прошлый|прошлом|следующей|следующий|следующем)\s+(?:неделе|неделю|месяце|месяц|квартале|квартал|году|год)\b)/iu;
const TIME_OF_DAY_PATTERN = /(?:\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:1[0-2]|0?[1-9])(?:[:.][0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\bв\s+(?:[01]?\d|2[0-3])(?:\s*(?:час(?:а|ов)?|ч\.))?\b)/iu;

/**
 * Resolves only the deliberately small calendar-relative vocabulary owned by
 * the runtime. The model must preserve the source lexeme in the entity's
 * unresolved temporal field; the evidence registry supplies the sole trusted
 * timestamp and timezone used for the calculation.
 */
export function resolveMemoryFormationCalendarDates(input: Readonly<{
    batch: MemoryCandidateBatch;
    sourceMaterial: MemoryFormationSourceMaterial;
    evidenceRegistry?: MemoryEvidenceRegistry;
}>): MemoryCandidateBatch {
    const sourceMessages = collectCitedSourceMessages(
        input.sourceMaterial,
        input.evidenceRegistry,
    );
    const candidates = input.batch.candidates.map((candidate, candidateIndex) => {
        return resolveCandidate(
            candidate,
            candidateIndex,
            sourceMessages,
        );
    });
    return candidates.every((candidate, index) => candidate === input.batch.candidates[index])
        ? input.batch
        : {candidates};
}

function resolveCandidate(
    candidate: MemoryCandidate,
    candidateIndex: number,
    sourceMessages: ReadonlyMap<string, readonly CitedSourceMessage[]>,
): MemoryCandidate {
    if (candidate.entity !== 'Fact' && candidate.entity !== 'Episode') return candidate;
    const field = candidate.entity === 'Fact' ? 'relativeAnchor' : 'timeDescription';
    const rawAnchor = candidate.data[field];
    const lexeme = typeof rawAnchor === 'string'
        ? CALENDAR_ANCHORS_BY_TEXT.get(normalizeAnchorText(rawAnchor))
        : undefined;
    const cited = citedMessages(candidate, sourceMessages);
    if (lexeme === undefined) {
        assertModelDidNotResolveRelativeSource(candidate, candidateIndex, cited, field);
        return candidate;
    }

    const unresolved = removeModelOwnedCalendarResolution(candidate);
    const source = uniqueSourceForLexeme(cited, lexeme.text);
    if (source === null) return unresolved;
    const author = source.evidence.author;
    if (
        author?.canonicalUserId === undefined
        || author.timezone === undefined
        || source.evidence.observedAt === undefined
    ) return unresolved;
    const observedDate = localCalendarDate(source.evidence.observedAt, author.timezone);
    if (observedDate === null) return unresolved;
    const targetDate = applyCalendarAnchor(
        observedDate,
        lexeme.anchor,
        candidate.entity,
    );
    const instant = localNoonInstant(targetDate, author.timezone);
    if (instant === null) return unresolved;

    if (candidate.entity === 'Fact') {
        const {relativeAnchor: _relativeAnchor, ...rest} = unresolved.data;
        return {...unresolved, data: {...rest, validAt: instant}};
    }
    return {
        ...unresolved,
        data: {
            ...unresolved.data,
            occurredAt: instant,
            timePrecision: 'day',
        },
    };
}

function removeModelOwnedCalendarResolution(candidate: MemoryCandidate): MemoryCandidate {
    if (candidate.entity === 'Fact') {
        if (!Object.prototype.hasOwnProperty.call(candidate.data, 'validAt')) return candidate;
        const {validAt: _validAt, ...data} = candidate.data;
        return {...candidate, data};
    }
    const hasOccurredAt = Object.prototype.hasOwnProperty.call(candidate.data, 'occurredAt');
    const hasPrecision = Object.prototype.hasOwnProperty.call(candidate.data, 'timePrecision');
    if (!hasOccurredAt && !hasPrecision) return candidate;
    const {occurredAt: _occurredAt, timePrecision: _timePrecision, ...data} = candidate.data;
    return {...candidate, data};
}

function assertModelDidNotResolveRelativeSource(
    candidate: MemoryCandidate,
    candidateIndex: number,
    cited: readonly CitedSourceMessage[],
    requiredField: 'relativeAnchor' | 'timeDescription',
): void {
    const resolvedField = candidate.entity === 'Fact' ? 'validAt' : 'occurredAt';
    if (typeof candidate.data[resolvedField] !== 'string') return;
    const eligible = cited.flatMap((source) => (
        canInferMissingAnchor(source)
            ? source.occurrences.map((occurrence) => ({source, occurrence}))
            : []
    ));
    if (eligible.length !== 1) return;
    throw new z.ZodError([{
        code: 'custom',
        path: ['candidates', candidateIndex, 'data', requiredField],
        message: 'A supported relative calendar source must preserve its unresolved anchor.',
    }]);
}

function canInferMissingAnchor(source: CitedSourceMessage): boolean {
    return source.occurrences.length === 1
        && !source.occurrences.some((occurrence) => (
            hasUnsupportedOccurrenceContext(source.content, occurrence)
        ))
        && !EXPLICIT_CALENDAR_PATTERN.test(source.content)
        && !UNSUPPORTED_RELATIVE_PATTERN.test(source.content)
        && !TIME_OF_DAY_PATTERN.test(source.content);
}

function uniqueSourceForLexeme(
    cited: readonly CitedSourceMessage[],
    lexeme: string,
): CitedSourceMessage | null {
    const containing = cited.map((source) => ({
        source,
        occurrences: source.occurrences.filter((occurrence) => occurrence.lexeme.text === lexeme),
    })).filter(({occurrences}) => occurrences.length > 0);
    if (containing.length !== 1 || containing[0]?.occurrences.length !== 1) return null;
    const source = containing[0].source;
    if (
        source.occurrences.some((occurrence) => (
            occurrence.lexeme.text === lexeme
            && hasUnsupportedOccurrenceContext(source.content, occurrence)
        ))
    ) return null;
    return source;
}

function citedMessages(
    candidate: MemoryCandidate,
    sourceMessages: ReadonlyMap<string, readonly CitedSourceMessage[]>,
): readonly CitedSourceMessage[] {
    const unique = new Map<string, CitedSourceMessage>();
    for (const ref of candidate.evidenceRefs ?? []) {
        for (const source of sourceMessages.get(ref) ?? []) {
            const key = [
                source.evidence.sourceType,
                source.evidence.sessionId,
                source.evidence.messageId,
            ].join('\u0000');
            unique.set(key, source);
        }
    }
    return [...unique.values()];
}

function collectCitedSourceMessages(
    sourceMaterial: MemoryFormationSourceMaterial,
    registry: MemoryEvidenceRegistry | undefined,
): ReadonlyMap<string, readonly CitedSourceMessage[]> {
    if (registry === undefined) return new Map();
    const evidence = new Map(registry.entries.map((entry) => [entry.ref, entry]));
    const collected = new Map<string, CitedSourceMessage[]>();
    for (const message of sourceMaterial.messages) {
        if (message.role !== 'user' || message.truncated) continue;
        for (const ref of message.evidenceRefs) {
            const entry = evidence.get(ref);
            if (
                entry?.kind !== 'message'
                || entry.role !== 'user'
                || entry.contentDigest !== contentDigest(message.content)
            ) continue;
            const source = Object.freeze({
                evidence: entry,
                content: message.content,
                occurrences: Object.freeze(extractSourceAnchorOccurrences(message.content)),
            });
            const existing = collected.get(ref) ?? [];
            existing.push(source);
            collected.set(ref, existing);
        }
    }
    return new Map(
        [...collected].map(([ref, messages]) => [ref, Object.freeze(messages)]),
    );
}

function extractSourceAnchorOccurrences(content: string): SourceAnchorOccurrence[] {
    const occurrences: SourceAnchorOccurrence[] = [];
    SOURCE_ANCHOR_PATTERN.lastIndex = 0;
    for (let match = SOURCE_ANCHOR_PATTERN.exec(content); match !== null; match = SOURCE_ANCHOR_PATTERN.exec(content)) {
        const text = match[1];
        const lexeme = CALENDAR_ANCHORS_BY_TEXT.get(normalizeAnchorText(text));
        if (lexeme === undefined) continue;
        occurrences.push({lexeme, index: match.index, end: SOURCE_ANCHOR_PATTERN.lastIndex});
    }
    return occurrences;
}

function hasUnsupportedOccurrenceContext(
    content: string,
    occurrence: SourceAnchorOccurrence,
): boolean {
    const contextStart = Math.max(0, occurrence.index - 40);
    const contextEnd = Math.min(content.length, occurrence.end + 40);
    const context = content.slice(contextStart, contextEnd);
    return UNSUPPORTED_RELATIVE_PATTERN.test(context)
        || TIME_OF_DAY_PATTERN.test(context)
        || recurrencePrefix(content.slice(contextStart, occurrence.index));
}

function recurrencePrefix(prefix: string): boolean {
    return /(?:\b(?:every|each)\s*$|\b(?:кажд(?:ый|ую|ое)|по)\s*$)/iu.test(prefix);
}

function localCalendarDate(observedAt: string, timezone: string): CalendarDate | null {
    const instant = new Date(observedAt);
    if (!Number.isFinite(instant.getTime())) return null;
    try {
        const parts = dateTimeParts(instant, timezone, false);
        return parts === null
            ? null
            : {year: parts.year, month: parts.month, day: parts.day};
    } catch {
        return null;
    }
}

function localNoonInstant(date: CalendarDate, timezone: string): string | null {
    const desired = Date.UTC(date.year, date.month - 1, date.day, 12, 0, 0, 0);
    let candidate = desired;
    try {
        for (let iteration = 0; iteration < 4; iteration += 1) {
            const parts = dateTimeParts(new Date(candidate), timezone, true);
            if (parts === null || parts.hour === undefined) return null;
            const represented = Date.UTC(
                parts.year,
                parts.month - 1,
                parts.day,
                parts.hour,
                parts.minute ?? 0,
                parts.second ?? 0,
                0,
            );
            const next = candidate + desired - represented;
            if (next === candidate) break;
            candidate = next;
        }
        const verified = dateTimeParts(new Date(candidate), timezone, true);
        if (
            verified === null
            || verified.year !== date.year
            || verified.month !== date.month
            || verified.day !== date.day
            || verified.hour !== 12
            || verified.minute !== 0
            || verified.second !== 0
        ) return null;
        return new Date(candidate).toISOString();
    } catch {
        return null;
    }
}

function dateTimeParts(
    instant: Date,
    timezone: string,
    includeTime: boolean,
): Readonly<{
    year: number;
    month: number;
    day: number;
    hour?: number;
    minute?: number;
    second?: number;
}> | null {
    const formatter = new Intl.DateTimeFormat('en-US-u-ca-iso8601-nu-latn', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(includeTime
            ? {
                hour: '2-digit' as const,
                minute: '2-digit' as const,
                second: '2-digit' as const,
                hourCycle: 'h23' as const,
            }
            : {}),
    });
    const values = new Map(
        formatter.formatToParts(instant)
            .filter(({type}) => type !== 'literal')
            .map(({type, value}) => [type, Number(value)]),
    );
    const year = values.get('year');
    const month = values.get('month');
    const day = values.get('day');
    if (year === undefined || month === undefined || day === undefined) return null;
    return {
        year,
        month,
        day,
        ...(includeTime
            ? {
                hour: values.get('hour'),
                minute: values.get('minute'),
                second: values.get('second'),
            }
            : {}),
    };
}

function applyCalendarAnchor(
    observed: CalendarDate,
    anchor: CalendarAnchor,
    entity: 'Fact' | 'Episode',
): CalendarDate {
    if (anchor.kind === 'offset') return addCalendarDays(observed, anchor.days);
    const observedWeekday = calendarWeekday(observed);
    if (anchor.relation === 'this') {
        const mondayOffset = (observedWeekday + 6) % 7;
        const targetOffset = (anchor.weekday + 6) % 7;
        return addCalendarDays(observed, targetOffset - mondayOffset);
    }
    if (anchor.relation === 'last') {
        const distance = (observedWeekday - anchor.weekday + 6) % 7 + 1;
        return addCalendarDays(observed, -distance);
    }
    if (anchor.relation === 'next') {
        const distance = (anchor.weekday - observedWeekday + 6) % 7 + 1;
        return addCalendarDays(observed, distance);
    }
    const distance = entity === 'Episode'
        ? -((observedWeekday - anchor.weekday + 7) % 7)
        : (anchor.weekday - observedWeekday + 7) % 7;
    return addCalendarDays(observed, distance);
}

function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
    const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
    return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
        day: shifted.getUTCDate(),
    };
}

function calendarWeekday(date: CalendarDate): number {
    return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function buildCalendarAnchorLexemes(): readonly CalendarAnchorLexeme[] {
    const lexemes: CalendarAnchorLexeme[] = [
        {text: 'today', anchor: {kind: 'offset', days: 0}},
        {text: 'yesterday', anchor: {kind: 'offset', days: -1}},
        {text: 'tomorrow', anchor: {kind: 'offset', days: 1}},
        {text: 'сегодня', anchor: {kind: 'offset', days: 0}},
        {text: 'вчера', anchor: {kind: 'offset', days: -1}},
        {text: 'завтра', anchor: {kind: 'offset', days: 1}},
    ];
    ENGLISH_WEEKDAYS.forEach((weekday, index) => {
        lexemes.push(
            {text: weekday, anchor: {kind: 'weekday', weekday: index, relation: 'bare'}},
            {text: `on ${weekday}`, anchor: {kind: 'weekday', weekday: index, relation: 'bare'}},
            {text: `this ${weekday}`, anchor: {kind: 'weekday', weekday: index, relation: 'this'}},
            {text: `last ${weekday}`, anchor: {kind: 'weekday', weekday: index, relation: 'last'}},
            {text: `next ${weekday}`, anchor: {kind: 'weekday', weekday: index, relation: 'next'}},
        );
    });
    for (const weekday of RUSSIAN_WEEKDAYS) {
        lexemes.push(
            {text: weekday.noun, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'bare'}},
            {text: `${weekday.noun === 'вторник' ? 'во' : 'в'} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'bare'}},
            {text: `${weekday.demonstrative} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'this'}},
            {text: `в ${weekday.demonstrative} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'this'}},
            {text: `${weekday.last} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'last'}},
            {text: `в ${weekday.last} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'last'}},
            {text: `${weekday.next} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'next'}},
            {text: `в ${weekday.next} ${weekday.noun}`, anchor: {kind: 'weekday', weekday: weekday.weekday, relation: 'next'}},
        );
    }
    return Object.freeze(
        [...new Map(lexemes.map((lexeme) => [lexeme.text, lexeme])).values()]
            .sort((left, right) => right.text.length - left.text.length),
    );
}

function normalizeAnchorText(value: string): string {
    return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('und');
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function contentDigest(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

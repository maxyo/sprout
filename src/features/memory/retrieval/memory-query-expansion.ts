/**
 * Turns a caller query into FTS5 expressions.
 *
 * This module is the ONLY producer of `mode: 'raw'` expressions in the memory
 * feature, and that is a security boundary rather than a style preference:
 * `raw` hands the string straight to FTS5, where a bare token is parsed as
 * syntax. `agent-system` becomes `no such column: system`, a lone `*` is
 * `unknown special query`, an unbalanced `"` is `unterminated string`, and an
 * empty expression is a syntax error — each surfacing as a raw `SqliteError`.
 * Every literal this module emits is therefore quoted with inner quotes
 * doubled, and a query that tokenizes to nothing yields `null` instead of an
 * expression.
 *
 * `raw` is needed because the other modes quote every token themselves, so a
 * trailing `*` reaches the index as part of the literal and prefix matching is
 * impossible. Prefix matching is what makes Russian work at all: the FTS5
 * table is built with `porter unicode61`, and porter stems Latin only, so
 * `кэшировании` never matches a document containing `кэшируем` on an exact
 * term. Truncating to a stem-ish prefix and matching `"кэшир"*` does.
 */

/** Tokens shorter than this are never truncated: the prefix would be noise. */
const MIN_PREFIX_TOKEN_LENGTH = 5;
/** Tokens at or above this length lose two characters instead of one. */
const LONG_TOKEN_LENGTH = 7;
/** Upper bound on tokens carried into an expression, to bound query cost. */
const MAX_TOKENS = 24;
const MAX_TOKEN_LENGTH = 64;

const TOKEN_SEPARATOR = /[^\p{L}\p{N}_]+/u;
const CYRILLIC = /\p{Script=Cyrillic}/u;

/**
 * Stopwords carry no selectivity and, in a `loose` disjunction, would match
 * nearly every row. Filtered from both passes — unless the query is nothing
 * but stopwords, in which case they are kept so the caller still gets a query.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
    // Russian
    'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то',
    'все', 'она', 'так', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за',
    'бы', 'по', 'только', 'ее', 'мне', 'было', 'вот', 'от', 'меня', 'еще',
    'нет', 'о', 'из', 'ему', 'теперь', 'когда', 'даже', 'ну', 'вдруг', 'ли',
    'если', 'уже', 'или', 'ни', 'быть', 'был', 'него', 'до', 'вас', 'нибудь',
    'опять', 'уж', 'вам', 'ведь', 'там', 'потом', 'себя', 'ничего', 'ей',
    'может', 'они', 'тут', 'где', 'есть', 'надо', 'ней', 'для', 'мы', 'тебя',
    'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'будто', 'чего', 'раз', 'тоже',
    'себе', 'под', 'будет', 'ж', 'тогда', 'кто', 'этот', 'того', 'потому',
    'этого', 'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти',
    'мой', 'тем', 'чтобы', 'нее', 'были', 'куда', 'зачем', 'всех', 'никогда',
    'можно', 'при', 'наконец', 'два', 'об', 'другой', 'хоть', 'после', 'над',
    'больше', 'тот', 'через', 'эти', 'нас', 'про', 'всего', 'них', 'какая',
    'много', 'разве', 'три', 'эту', 'моя', 'впрочем', 'свою', 'этой', 'перед',
    'иногда', 'лучше', 'чуть', 'том', 'нельзя', 'такой', 'им', 'более',
    'всегда', 'конечно', 'всю', 'между',
    // English
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can',
    'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i',
    'if', 'in', 'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or',
    'our', 'so', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
    'these', 'they', 'this', 'to', 'too', 'was', 'we', 'were', 'what', 'when',
    'where', 'which', 'who', 'why', 'will', 'with', 'you', 'your',
]);

export type MemoryQueryExpansion = Readonly<{
    /** The normalized, stopword-filtered tokens the expressions were built from. */
    tokens: readonly string[];
    /**
     * Exact phrase OR the conjunction of every token's variants. Precise: it is
     * the pass whose hits deserve the higher fusion weight.
     */
    strict: string | null;
    /**
     * Disjunction of every token's variants. Recall-oriented and noisy, so it
     * enters fusion as a lower-weighted source. `null` when it would repeat
     * `strict` exactly and a second store round-trip would buy nothing.
     */
    loose: string | null;
}>;

const EMPTY_EXPANSION: MemoryQueryExpansion = Object.freeze({
    tokens: Object.freeze([]),
    strict: null,
    loose: null,
});

/** Quotes one FTS5 string literal. The doubling is what makes `"` survivable. */
export function quoteFts5Literal(value: string): string {
    return `"${value.replace(/"/gu, '""')}"`;
}

export function normalizeMemoryQuery(query: string): string {
    return query.normalize('NFKC').toLowerCase();
}

export function tokenizeMemoryQuery(query: string): readonly string[] {
    return normalizeMemoryQuery(query)
        .split(TOKEN_SEPARATOR)
        .filter((token) => token.length > 0)
        .map((token) => token.slice(0, MAX_TOKEN_LENGTH));
}

/**
 * The term variants one token expands into.
 *
 * `ё` is not folded to `е` by `porter unicode61 remove_diacritics 2`, so
 * `учет` does not find `учёт`. The folded variant is emitted alongside the
 * original; never the reverse, because folding `е` to `ё` would invent a word.
 */
/**
 * The stem a Cyrillic token is matched by, or the token itself.
 *
 * The FTS5 tokenizer stems Latin only, so Russian matches exactly or not at all — see this
 * module's header. Exported because the as-of scan has to agree with the lexical leg to the
 * character: it ranks a pinned result set by substring containment, and a private copy of
 * this rule silently drifted from the one here until they disagreed about which queries hit.
 */
export function memoryTokenStem(token: string): string {
    if (!CYRILLIC.test(token) || token.length < MIN_PREFIX_TOKEN_LENGTH) return token;
    return token.slice(0, token.length - (token.length >= LONG_TOKEN_LENGTH ? 2 : 1));
}

export function expandMemoryToken(token: string): readonly string[] {
    const variants = token.includes('ё') ? [token, token.replace(/ё/gu, 'е')] : [token];
    const terms = new Set<string>();
    for (const variant of variants) {
        terms.add(prefixTerm(variant));
    }
    return Object.freeze([...terms]);
}

/**
 * The tokens a query is actually matched by: stopwords dropped unless that would leave
 * nothing, and bounded so one long question cannot become an unbounded expression.
 *
 * Exported because the as-of scan ranks by the same terms. It used to call
 * `tokenizeMemoryQuery` directly, which meant a historical read scored every candidate
 * against `и`, `в` and `не` as well — and a query made only of stopwords scored zero and
 * dropped every candidate, where the live leg would have kept them.
 */
export function selectMemoryQueryTokens(query: string): readonly string[] {
    const all = tokenizeMemoryQuery(query);
    if (all.length === 0) return all;
    const meaningful = all.filter((token) => !STOPWORDS.has(token));
    return (meaningful.length === 0 ? all : meaningful).slice(0, MAX_TOKENS);
}

export function expandMemoryQuery(query: string): MemoryQueryExpansion {
    const tokens = selectMemoryQueryTokens(query);
    if (tokens.length === 0) return EMPTY_EXPANSION;

    const conjunction = tokens
        .map((token) => group(expandMemoryToken(token), 'OR'))
        .join(' AND ');

    const phrases = new Set<string>([quoteFts5Literal(tokens.join(' '))]);
    if (tokens.some((token) => token.includes('ё'))) {
        phrases.add(quoteFts5Literal(tokens.map((token) => token.replace(/ё/gu, 'е')).join(' ')));
    }

    const strictParts = [...phrases].map((phrase) => `(${phrase})`);
    const conjunctionPart = `(${conjunction})`;
    if (!strictParts.includes(conjunctionPart)) strictParts.push(conjunctionPart);
    const strict = strictParts.join(' OR ');

    const looseTerms = new Set<string>();
    for (const token of tokens) {
        for (const term of expandMemoryToken(token)) looseTerms.add(term);
    }
    const loose = [...looseTerms].map((term) => `(${term})`).join(' OR ');

    return Object.freeze({
        tokens: Object.freeze(tokens),
        strict,
        loose: loose === strict ? null : loose,
    });
}

/**
 * Latin tokens are matched exactly: porter already reduces `caching`,
 * `cached` and `caches` to one stem, and a prefix on top of that only adds
 * false positives. Cyrillic tokens get no stemming at all, so a prefix is the
 * whole morphology story: short words stay exact (`база` must not match
 * `базар`), medium ones drop one character, long ones drop two.
 */
function prefixTerm(token: string): string {
    const stem = memoryTokenStem(token);
    return stem === token ? quoteFts5Literal(token) : `${quoteFts5Literal(stem)}*`;
}

function group(terms: readonly string[], operator: 'OR' | 'AND'): string {
    if (terms.length === 1) return terms[0];
    return `(${terms.join(` ${operator} `)})`;
}

declare const __sproutSha256: (text: string) => string;
declare const __sproutTruncateUtf8: (text: string, maxBytes: number, suffix: string) => string;
declare const __sproutSerializeJson: (value: unknown) => string;
declare const __sproutCanonicalJson: (json: string) => string;

function installWorkflowScriptHelpers(): void {
    const hash = __sproutSha256;
    const truncate = __sproutTruncateUtf8;
    const serializeJson = __sproutSerializeJson;
    const canonicalJson = __sproutCanonicalJson;
    const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
    const globals = globalThis as unknown as Record<string, unknown>;
    function canonical(value: unknown): string {
        return canonicalJson(serializeJson(value));
    }
    function list<T>(value: readonly T[]): readonly T[] {
        if (!Array.isArray(value)) throw new Error('Expected an array.');
        if (value.length > 1000) throw new Error('Collection exceeds 1000 items.');
        return value as readonly T[];
    }
    function limit(value: number): number {
        if (!Number.isSafeInteger(value) || value < 0 || value > 1000) {
            throw new Error('Collection limit must be an integer between 0 and 1000.');
        }
        return value;
    }
    function requirePresent<T>(value: T | null | undefined, message: string): T {
        if (typeof message !== 'string' || message.trim().length === 0 || message.length > 512) {
            throw new Error('requirePresent needs a message of 1–512 characters.');
        }
        if (value === null || value === undefined) throw new Error(message);
        return value;
    }
    function equal(left: unknown, right: unknown): boolean {
        if (left === undefined || right === undefined) return left === right;
        return canonical(left) === canonical(right);
    }
    function indexBy<T, R>(items: readonly T[], key: (value: T) => string, value: (value: T) => R): Record<string, R> {
        const output: Record<string, R> = Object.create(null) as Record<string, R>;
        for (const item of list(items)) {
            const name = key(item);
            if (typeof name !== 'string' || forbidden.has(name)) throw new Error('Invalid index key.');
            if (Object.prototype.hasOwnProperty.call(output, name)) throw new Error(`Duplicate index key: ${name}`);
            output[name] = value(item);
        }
        return output;
    }
    function distinctBy<T>(items: readonly T[], key: (value: T) => unknown): T[] {
        const seen = new Set<string>();
        return list(items).filter((item) => {
            const identity = canonical(key(item));
            if (seen.has(identity)) return false;
            seen.add(identity);
            return true;
        });
    }
    type SortKey = null | boolean | number | string;
    function sortBy<T>(items: readonly T[], key: (value: T) => SortKey): T[] {
        const rank = (value: SortKey): number => value === null ? 0
            : typeof value === 'boolean' ? 1 : typeof value === 'number' ? 2 : 3;
        return list(items).map((value, index) => {
            const selected = key(value);
            if (selected !== null && !['string', 'boolean', 'number'].includes(typeof selected)) {
                throw new Error('sortBy requires scalar keys.');
            }
            if (typeof selected === 'number' && !Number.isFinite(selected)) throw new Error('Non-finite sort key.');
            return {value, index, key: selected};
        }).sort((a, b) => {
            if (a.key === b.key) return a.index - b.index;
            if (typeof a.key === 'string' && typeof b.key === 'string') return a.key < b.key ? -1 : 1;
            if (typeof a.key === 'number' && typeof b.key === 'number') return a.key - b.key;
            if (typeof a.key === 'boolean' && typeof b.key === 'boolean') return Number(a.key) - Number(b.key);
            return rank(a.key) - rank(b.key);
        }).map(({value}) => value);
    }
    function memberOf(value: unknown, collection: unknown): boolean {
        if (Array.isArray(collection)) return collection.some((item: unknown) => equal(value, item));
        if (typeof collection === 'object' && collection !== null && typeof value === 'string') {
            return Object.prototype.hasOwnProperty.call(collection, value);
        }
        throw new Error('Membership requires an array or an object.');
    }
    function workflowIndex<T>(collection: readonly T[] | Readonly<Record<string, T>>, index: string | number): T {
        if (Array.isArray(collection)) {
            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= collection.length) {
                throw new Error('Array index is outside the collection.');
            }
            return collection[index] as T;
        }
        if (typeof index !== 'string' || forbidden.has(index) || !Object.prototype.hasOwnProperty.call(collection, index)) {
            throw new Error('Object index is unavailable.');
        }
        return (collection as Readonly<Record<string, T>>)[index];
    }
    const helpers: Record<string, unknown> = {
        requirePresent,
        canonicalSha256: (value: unknown) => `sha256:${hash(canonical(value))}`,
        deterministicUuid: (value: unknown) => {
            const chars = hash(canonical(value)).slice(0, 32).split('');
            chars[12] = '4';
            chars[16] = ((Number.parseInt(chars[16] ?? '0', 16) & 3) | 8).toString(16);
            const hex = chars.join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        },
        size: (value: string | readonly unknown[] | Record<string, unknown>) => typeof value === 'string'
            ? Array.from(value).length : Array.isArray(value) ? value.length : Object.keys(value).length,
        take: <T>(items: readonly T[], count: number) => list(items).slice(0, limit(count)),
        requireMaxSize: <T>(items: readonly T[], count: number) => {
            if (list(items).length > limit(count)) throw new Error(`Collection exceeds ${count} items.`);
            return items;
        },
        requireNonEmpty: <T>(items: readonly T[]) => {
            if (list(items).length === 0) throw new Error('Expected a non-empty collection.');
            return items;
        },
        compact: <T>(items: readonly (T | null)[]) => list(items).filter((item) => item !== null),
        flattenOne: <T>(items: readonly (readonly T[])[]) => list(list(items).flatMap((item) => [...list(item)])),
        enumerate: <T>(items: readonly T[]) => list(items).map((value, index) => ({index, value})),
        distinctBy,
        indexBy: <T>(items: readonly T[], key: (value: T) => string) => indexBy(items, key, (item) => item),
        associateBy: indexBy,
        sortBy,
        sumBy: <T>(items: readonly T[], key: (value: T) => number) => list(items).reduce((sum, item) => {
            const value = key(item);
            if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(sum + value)) {
                throw new Error('sumBy requires finite numbers.');
            }
            return sum + value;
        }, 0),
        existsOne: <T>(items: readonly T[], predicate: (item: T) => boolean) => list(items).filter(predicate).length === 1,
        mergeShallow: (left: unknown, right: unknown) => {
            if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object'
                || Array.isArray(left) || Array.isArray(right)) throw new Error('mergeShallow requires objects.');
            const merged = {...left, ...right};
            if (Object.keys(merged).length > 1000) throw new Error('Object exceeds the collection size limit.');
            for (const key of Object.keys(merged)) if (forbidden.has(key)) throw new Error(`Forbidden object key: ${key}`);
            return merged;
        },
        workflowEqual: equal,
        memberOf,
        workflowIndex,
        has: (value: unknown) => value !== undefined,
        contains: (value: string | readonly unknown[], part: unknown) => typeof value === 'string'
            ? value.includes(String(part)) : value.some((item) => equal(item, part)),
        truncateUtf8: (text: string, maxBytes: number, suffix = '') => {
            if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 1_000_000) {
                throw new Error('truncateUtf8 maxBytes must be an integer between 0 and 1000000.');
            }
            return truncate(text, maxBytes, suffix);
        },
        lowerAscii: (text: string) => text.replace(/[A-Z]/g, (char) => char.toLowerCase()),
        upperAscii: (text: string) => text.replace(/[a-z]/g, (char) => char.toUpperCase()),
        replaceAll: (text: string, from: string, to: string) => text.split(from).join(to),
        matches: (text: string, pattern: string) => new RegExp(pattern, 'u').test(text),
        bool: (value: unknown) => Boolean(value),
        double: (value: unknown) => Number(value),
        int: (value: unknown) => Math.trunc(Number(value)),
        uint: (value: unknown) => {
            const numeric = Math.trunc(Number(value));
            if (numeric < 0) throw new Error('uint requires a non-negative number.');
            return numeric;
        },
        string: (value: unknown) => String(value),
        dyn: <T>(value: T) => value,
    };
    for (const [name, value] of Object.entries(helpers)) {
        Object.defineProperty(globals, name, {value: Object.freeze(value), writable: false, configurable: false});
    }
}

export const WORKFLOW_SCRIPT_HELPERS_SOURCE = `(${installWorkflowScriptHelpers.toString()})();`;

export const WORKFLOW_SCRIPT_HELPER_NAMES: ReadonlySet<string> = new Set([
    'requirePresent', 'canonicalSha256', 'deterministicUuid', 'size', 'take', 'requireMaxSize',
    'requireNonEmpty', 'compact', 'flattenOne', 'enumerate', 'distinctBy', 'indexBy', 'associateBy',
    'sortBy', 'sumBy', 'existsOne', 'mergeShallow', 'workflowEqual', 'memberOf', 'workflowIndex',
    'has', 'contains', 'truncateUtf8', 'lowerAscii', 'upperAscii', 'replaceAll', 'matches',
    'bool', 'double', 'int', 'uint', 'string', 'dyn',
]);

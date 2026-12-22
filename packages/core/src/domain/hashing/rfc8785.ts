import {createHash} from 'node:crypto';

export type CanonicalJsonValue =
    | null
    | boolean
    | number
    | string
    | CanonicalJsonValue[]
    | {[key: string]: CanonicalJsonValue};

export interface Rfc8785Limits {
    readonly maxDepth?: number;
    readonly maxArrayItems?: number;
    readonly maxObjectKeys?: number;
    readonly maxBytes?: number;
}

interface ResolvedRfc8785Limits {
    readonly maxDepth: number;
    readonly maxArrayItems: number;
    readonly maxObjectKeys: number;
    readonly maxBytes: number;
}

const DEFAULT_MAX_DEPTH = 128;
const DEFAULT_MAX_ARRAY_ITEMS = 100_000;
const DEFAULT_MAX_OBJECT_KEYS = 100_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export function canonicalizeRfc8785(value: unknown, limits: Rfc8785Limits = {}): string {
    const resolved = resolveLimits(limits);
    const canonical = serialize(value, resolved, 0, new Set<object>());
    const byteLength = Buffer.byteLength(canonical, 'utf8');
    if (byteLength > resolved.maxBytes) {
        throw new TypeError(`Canonical JSON exceeds the ${resolved.maxBytes} byte limit.`);
    }
    return canonical;
}

export function sha256Rfc8785(value: unknown, limits?: Rfc8785Limits): string {
    const digest = createHash('sha256')
        .update(canonicalizeRfc8785(value, limits), 'utf8')
        .digest('hex');
    return `sha256:${digest}`;
}

function serialize(
    value: unknown,
    limits: ResolvedRfc8785Limits,
    depth: number,
    ancestors: Set<object>,
): string {
    if (depth > limits.maxDepth) {
        throw new TypeError(`Canonical JSON exceeds the ${limits.maxDepth} nesting-depth limit.`);
    }
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('RFC 8785 does not permit non-finite numbers.');
        }
        return Object.is(value, -0) ? '0' : JSON.stringify(value);
    }
    if (typeof value === 'string') {
        assertUnicodeScalarString(value);
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        if (value.length > limits.maxArrayItems) {
            throw new TypeError(`Canonical JSON array exceeds the ${limits.maxArrayItems} item limit.`);
        }
        assertDenseArray(value);
        return withAncestor(value, ancestors, () =>
            `[${value.map((item) => serialize(item, limits, depth + 1, ancestors)).join(',')}]`
        );
    }
    if (isPlainJsonObject(value)) {
        assertNoEnumerableSymbolKeys(value);
        const keys = Object.keys(value);
        assertEnumerableDataProperties(value, keys);
        if (keys.length > limits.maxObjectKeys) {
            throw new TypeError(`Canonical JSON object exceeds the ${limits.maxObjectKeys} key limit.`);
        }
        for (const key of keys) assertUnicodeScalarString(key);
        keys.sort(compareUtf16CodeUnits);
        return withAncestor(value, ancestors, () => {
            const properties = keys.map((key) => {
                const nested = value[key];
                if (nested === undefined) {
                    throw new TypeError('RFC 8785 does not permit undefined object values.');
                }
                return `${JSON.stringify(key)}:${serialize(nested, limits, depth + 1, ancestors)}`;
            });
            return `{${properties.join(',')}}`;
        });
    }
    throw new TypeError(`RFC 8785 cannot canonicalize a value of type ${describeValue(value)}.`);
}

function withAncestor(
    value: object,
    ancestors: Set<object>,
    operation: () => string,
): string {
    if (ancestors.has(value)) throw new TypeError('RFC 8785 does not permit cyclic values.');
    ancestors.add(value);
    try {
        return operation();
    } finally {
        ancestors.delete(value);
    }
}

function assertDenseArray(value: readonly unknown[]): void {
    for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
            throw new TypeError('RFC 8785 does not permit sparse arrays.');
        }
    }
    for (const key of Object.keys(value)) {
        if (!isCanonicalArrayIndex(key, value.length)) {
            throw new TypeError('RFC 8785 does not permit enumerable non-index array properties.');
        }
    }
    assertEnumerableDataProperties(value, Object.keys(value));
    assertNoEnumerableSymbolKeys(value);
}

function assertUnicodeScalarString(value: string): void {
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) {
                throw new TypeError('RFC 8785 input contains an unpaired high surrogate.');
            }
            index += 1;
            continue;
        }
        if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            throw new TypeError('RFC 8785 input contains an unpaired low surrogate.');
        }
    }
}

function assertNoEnumerableSymbolKeys(value: object): void {
    if (Object.getOwnPropertySymbols(value).some((symbol) =>
        Object.prototype.propertyIsEnumerable.call(value, symbol)
    )) {
        throw new TypeError('RFC 8785 does not permit enumerable symbol-keyed properties.');
    }
}

function assertEnumerableDataProperties(
    value: object,
    keys: readonly string[],
): void {
    for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) {
            throw new TypeError('RFC 8785 does not permit accessor-backed enumerable properties.');
        }
    }
}

function isCanonicalArrayIndex(key: string, length: number): boolean {
    if (!/^(?:0|[1-9]\d*)$/.test(key)) return false;
    const index = Number(key);
    return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key;
}

function resolveLimits(limits: Rfc8785Limits): ResolvedRfc8785Limits {
    return {
        maxDepth: boundedLimit(limits.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth'),
        maxArrayItems: boundedLimit(
            limits.maxArrayItems,
            DEFAULT_MAX_ARRAY_ITEMS,
            'maxArrayItems',
        ),
        maxObjectKeys: boundedLimit(
            limits.maxObjectKeys,
            DEFAULT_MAX_OBJECT_KEYS,
            'maxObjectKeys',
        ),
        maxBytes: boundedLimit(limits.maxBytes, DEFAULT_MAX_BYTES, 'maxBytes'),
    };
}

function boundedLimit(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved < 0) {
        throw new TypeError(`${name} must be a non-negative safe integer.`);
    }
    return resolved;
}

function compareUtf16CodeUnits(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value) as object | null;
    return prototype === Object.prototype || prototype === null;
}

function describeValue(value: unknown): string {
    if (value instanceof Date) return 'Date';
    if (Buffer.isBuffer(value)) return 'Buffer';
    return typeof value;
}

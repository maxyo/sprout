import {contractRef} from '@sprout/sdk';
import {z, type ZodType} from 'zod';

/**
 * Synthesises a live Zod schema from a Draft 2020-12 JSON Schema so that a
 * contract authored as JSON Schema — inline in a workflow YAML, or in a
 * standalone contract file — becomes expression-visible and runtime-parsable
 * exactly like a contract authored in Zod.
 *
 * The synthesised schema is never the authority on whether a value is valid.
 * Ajv has already validated the value against the source JSON Schema by the
 * time Zod sees it, so the synthesis only has to describe the *shape* well
 * enough for the JavaScript type bridge and the exact-value parser. The consequence
 * that drives every decision below: the synthesised schema must never be
 * stricter than its source, because a rejection here is a rejection of a value
 * the contract actually admits.
 */

export class JsonSchemaZodSynthesisError extends Error {
    public constructor(
        message: string,
        public readonly contractId: string,
        public readonly pointer: string,
    ) {
        super(`Contract "${contractId}" at "${pointer}": ${message}`);
        this.name = 'JsonSchemaZodSynthesisError';
    }
}

export type JsonSchemaZodSynthesisLimits = Readonly<{
    maxNodes?: number;
    maxDepth?: number;
}>;

export type JsonSchemaZodSynthesisOutcome =
    | Readonly<{ok: true; schema: ZodType}>
    | Readonly<{ok: false; error: JsonSchemaZodSynthesisError}>;

const DEFAULT_MAX_NODES = 4_096;

/**
 * Stays well under `MAX_EXACT_ZOD_PARSE_DEPTH` so a schema that synthesises
 * cannot then blow the runtime parser's own depth budget.
 */
const DEFAULT_MAX_DEPTH = 128;

const CONTRACT_ID_PATTERN = /^[A-Za-z][A-Za-z\d+.-]*:/u;

const FORBIDDEN_PROPERTY_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Keywords that can only shrink the set of accepted instances without changing
 * an instance's shape or the set of statically known fields. Ajv enforces every
 * one of them authoritatively before Zod runs, and none of them can influence a
 * JavaScript type, so translating them buys nothing and costs real divergence: Ajv
 * measures `minLength` in code points while Zod measures it in UTF-16 code
 * units, so a string carrying an emoji would pass validation and then be
 * rejected by the very schema that is supposed to merely describe it.
 *
 * `default` belongs here for a sharper reason: Ajv materialises defaults
 * *before* it validates, so a `.default()` on the Zod side would be a second,
 * independent default engine that can disagree with the first.
 */
const IGNORED_KEYWORDS = new Set([
    '$comment',
    '$schema',
    'contains',
    'contentEncoding',
    'contentMediaType',
    'contentSchema',
    'default',
    'dependentRequired',
    'deprecated',
    'description',
    'examples',
    'exclusiveMaximum',
    'exclusiveMinimum',
    'format',
    'maxContains',
    'maxItems',
    'maxLength',
    'maxProperties',
    'maximum',
    'minContains',
    'minItems',
    'minLength',
    'minProperties',
    'minimum',
    'multipleOf',
    'pattern',
    'propertyNames',
    'readOnly',
    'title',
    'uniqueItems',
    'writeOnly',
]);

/**
 * Declarations rather than applicators: they identify the schema resource and
 * hold reusable subschemas, so they neither constrain the instance nor conflict
 * with a sibling `$ref`. The root node always carries `$id`, and a contract
 * whose root is a `$ref` into its own `$defs` is the ordinary way to write a
 * recursive shape.
 */
const REF_COMPATIBLE_KEYWORDS = new Set(['$ref', '$id', '$defs', 'definitions']);

const STRUCTURAL_KEYWORDS = new Set([
    '$defs',
    '$id',
    '$ref',
    'additionalProperties',
    'anyOf',
    'const',
    'definitions',
    'enum',
    'items',
    'oneOf',
    'properties',
    'required',
    'type',
]);

/**
 * Rejected with a purpose-written message rather than the generic
 * unsupported-keyword one, because each of these fails for its own reason.
 */
const REJECTED_KEYWORD_REASONS: ReadonlyMap<string, string> = new Map([
    ['allOf', 'allOf composes schemas; declare the merged shape directly'],
    ['not', 'not cannot be projected onto a Zod type'],
    ['if', 'if/then/else can introduce fields that no static type can see'],
    ['then', 'if/then/else can introduce fields that no static type can see'],
    ['else', 'if/then/else can introduce fields that no static type can see'],
    ['patternProperties', 'patternProperties has no Zod equivalent; use additionalProperties'],
    ['dependentSchemas', 'dependentSchemas has no Zod equivalent'],
    ['unevaluatedProperties', 'unevaluatedProperties has no Zod equivalent'],
    ['unevaluatedItems', 'unevaluatedItems has no Zod equivalent'],
    ['prefixItems', 'tuple synthesis is unsupported; use a uniform array or an object'],
    ['$anchor', '$anchor is not supported; reference $defs by pointer'],
    ['$dynamicRef', '$dynamicRef is not supported'],
    ['$dynamicAnchor', '$dynamicAnchor is not supported'],
    ['$vocabulary', '$vocabulary is not supported'],
]);

export function synthesizeZodFromJsonSchema(
    contractId: string,
    jsonSchema: Readonly<Record<string, unknown>>,
    limits: JsonSchemaZodSynthesisLimits = {},
): ZodType {
    return new Synthesizer(contractId, jsonSchema, limits).run();
}

export function trySynthesizeZodFromJsonSchema(
    contractId: string,
    jsonSchema: Readonly<Record<string, unknown>>,
    limits: JsonSchemaZodSynthesisLimits = {},
): JsonSchemaZodSynthesisOutcome {
    try {
        return {ok: true, schema: synthesizeZodFromJsonSchema(contractId, jsonSchema, limits)};
    } catch (error) {
        if (error instanceof JsonSchemaZodSynthesisError) return {ok: false, error};
        throw error;
    }
}

class Synthesizer {
    private readonly maxNodes: number;
    private readonly maxDepth: number;
    private nodeCount = 0;

    /**
     * Keyed by resolved JSON pointer, not by node identity. A YAML alias makes
     * one node object appear at several pointers, and each occurrence must get
     * its own instance so the JavaScript bridge — which names object types by
     * `{contractId, schemaDigest, path}` — sees a distinct named type per path.
     * Sharing by pointer is what makes a `$ref` cycle terminate.
     */
    private readonly byPointer = new Map<string, ZodType>();

    public constructor(
        private readonly contractId: string,
        private readonly root: Readonly<Record<string, unknown>>,
        limits: JsonSchemaZodSynthesisLimits,
    ) {
        this.maxNodes = limits.maxNodes ?? DEFAULT_MAX_NODES;
        this.maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
    }

    public run(): ZodType {
        return this.visit(this.root, '', 0);
    }

    private fail(message: string, pointer: string): never {
        throw new JsonSchemaZodSynthesisError(message, this.contractId, pointer || '/');
    }

    private visit(node: unknown, pointer: string, depth: number): ZodType {
        if (depth > this.maxDepth) {
            this.fail(`schema nesting exceeds ${this.maxDepth} levels`, pointer);
        }
        this.nodeCount += 1;
        if (this.nodeCount > this.maxNodes) {
            this.fail(`schema exceeds ${this.maxNodes} nodes`, pointer);
        }
        if (typeof node === 'boolean') {
            this.fail('boolean schemas are not supported; declare an explicit type', pointer);
        }
        if (!isRecord(node)) {
            this.fail('schema node must be an object', pointer);
        }
        this.assertKeywordsSupported(node, pointer);

        const ref = node.$ref;
        if (ref !== undefined) return this.visitRef(node, ref, pointer, depth);
        if (node.const !== undefined) return this.visitConst(node.const, pointer);
        if (node.enum !== undefined) return this.visitEnum(node.enum, pointer);
        if (node.anyOf !== undefined) return this.visitUnion(node.anyOf, 'anyOf', pointer, depth);
        if (node.oneOf !== undefined) return this.visitUnion(node.oneOf, 'oneOf', pointer, depth);
        return this.visitTyped(node, pointer, depth);
    }

    private assertKeywordsSupported(
        node: Readonly<Record<string, unknown>>,
        pointer: string,
    ): void {
        for (const keyword of Object.keys(node)) {
            const rejection = REJECTED_KEYWORD_REASONS.get(keyword);
            if (rejection !== undefined) this.fail(rejection, join(pointer, keyword));
            if (IGNORED_KEYWORDS.has(keyword) || STRUCTURAL_KEYWORDS.has(keyword)) continue;
            this.fail(`unsupported JSON Schema keyword "${keyword}"`, join(pointer, keyword));
        }
    }

    private visitRef(
        node: Readonly<Record<string, unknown>>,
        ref: unknown,
        pointer: string,
        depth: number,
    ): ZodType {
        if (typeof ref !== 'string' || ref.trim() === '') {
            this.fail('$ref must be a non-empty string', join(pointer, '$ref'));
        }
        const siblings = Object.keys(node).filter(
            (keyword) => !REF_COMPATIBLE_KEYWORDS.has(keyword)
                && !IGNORED_KEYWORDS.has(keyword),
        );
        if (siblings.length > 0) {
            this.fail(
                `$ref cannot be combined with ${JSON.stringify(siblings.sort()[0])}`,
                pointer,
            );
        }
        if (ref.startsWith('#')) return this.visitLocalRef(ref, pointer, depth);
        if (ref.includes('#')) {
            this.fail(
                'a cross-contract $ref must name a whole contract and cannot carry a fragment',
                join(pointer, '$ref'),
            );
        }
        if (!CONTRACT_ID_PATTERN.test(ref)) {
            this.fail(
                'a non-local $ref must be an absolute contract id',
                join(pointer, '$ref'),
            );
        }
        return contractRef(ref) as ZodType;
    }

    /**
     * Always lazy, even for a reference that does not close a cycle: the shared
     * instance per pointer is what stops a self-referential contract from
     * recursing forever, and uniformity keeps that guarantee from depending on
     * an is-this-a-cycle analysis.
     */
    private visitLocalRef(ref: string, pointer: string, depth: number): ZodType {
        const target = ref === '#' ? '' : decodePointer(ref.slice(1), () => this.fail(
            `$ref "${ref}" is not a valid JSON pointer`,
            join(pointer, '$ref'),
        ));
        const cached = this.byPointer.get(target);
        if (cached !== undefined) return cached;

        const resolved = resolvePointer(this.root, target);
        if (resolved === undefined) {
            this.fail(`$ref "${ref}" does not resolve within this contract`, join(pointer, '$ref'));
        }
        let inner: ZodType | undefined;
        const lazy = z.lazy(() => {
            if (inner === undefined) inner = this.visit(resolved, target, depth + 1);
            return inner;
        });
        this.byPointer.set(target, lazy);
        // Force it now so a broken target fails at synthesis rather than at the
        // first value that happens to reach it.
        lazy.unwrap();
        return lazy;
    }

    private visitConst(value: unknown, pointer: string): ZodType {
        if (value === null) return z.null();
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            return z.literal(value);
        }
        this.fail('const must be a string, number, boolean or null', join(pointer, 'const'));
    }

    private visitEnum(values: unknown, pointer: string): ZodType {
        const enumPointer = join(pointer, 'enum');
        if (!Array.isArray(values) || values.length === 0) {
            this.fail('enum must be a non-empty array', enumPointer);
        }
        if (values.every((value): value is string => typeof value === 'string')) {
            return z.enum([...values]);
        }
        const members = values.map(
            (value, index) => this.visitConst(value, join(enumPointer, String(index))),
        );
        return unionOf(members);
    }

    private visitUnion(
        members: unknown,
        keyword: 'anyOf' | 'oneOf',
        pointer: string,
        depth: number,
    ): ZodType {
        const unionPointer = join(pointer, keyword);
        if (!Array.isArray(members) || members.length === 0) {
            this.fail(`${keyword} must be a non-empty array`, unionPointer);
        }
        // `X | null` is how Zod itself renders `.nullable()`, so recognising it
        // keeps a JSON-Schema-authored contract type-identical to a Zod-authored
        // one with the same materialised schema.
        if (members.length === 2) {
            const nullIndex = members.findIndex(isBareNullSchema);
            if (nullIndex !== -1) {
                const otherIndex = nullIndex === 0 ? 1 : 0;
                return this.visit(
                    members[otherIndex],
                    join(unionPointer, String(otherIndex)),
                    depth + 1,
                ).nullable();
            }
        }
        return unionOf(members.map(
            (member, index) => this.visit(member, join(unionPointer, String(index)), depth + 1),
        ));
    }

    private visitTyped(
        node: Readonly<Record<string, unknown>>,
        pointer: string,
        depth: number,
    ): ZodType {
        const type: unknown = node.type;
        if (Array.isArray(type)) {
            const members: readonly unknown[] = type;
            const nullIndex = members.indexOf('null');
            if (members.length !== 2 || nullIndex === -1) {
                this.fail(
                    'a type array is only supported as an exact [type, "null"] pair',
                    join(pointer, 'type'),
                );
            }
            const base = members[nullIndex === 0 ? 1 : 0];
            return this.visitTyped({...node, type: base}, pointer, depth).nullable();
        }
        switch (type) {
            case 'string': return z.string();
            case 'boolean': return z.boolean();
            case 'number':
            case 'integer': return z.number();
            case 'null': return z.null();
            case 'array': return this.visitArray(node, pointer, depth);
            case 'object': return this.visitObject(node, pointer, depth);
            default:
                this.fail(
                    typeof type === 'string'
                        ? `unsupported type "${type}"`
                        : 'schema node must declare type, enum, const, anyOf, oneOf or $ref',
                    pointer,
                );
        }
    }

    private visitArray(
        node: Readonly<Record<string, unknown>>,
        pointer: string,
        depth: number,
    ): ZodType {
        if (node.items === undefined) {
            this.fail('array schemas must declare items', pointer);
        }
        return z.array(this.visit(node.items, join(pointer, 'items'), depth + 1));
    }

    private visitObject(
        node: Readonly<Record<string, unknown>>,
        pointer: string,
        depth: number,
    ): ZodType {
        const additional = node.additionalProperties;
        if (additional === undefined) {
            this.fail(
                'object schemas must declare additionalProperties explicitly '
                + '(use false for a closed contract)',
                pointer,
            );
        }
        const additionalPointer = join(pointer, 'additionalProperties');
        const properties = node.properties;
        if (properties === undefined) {
            if (additional === false) {
                this.fail(
                    'an object with no properties and additionalProperties: false admits '
                    + 'only the empty object; declare properties or an additionalProperties schema',
                    pointer,
                );
            }
            if (additional === true || isEmptyRecord(additional)) {
                this.fail(
                    'an open object with no properties has no statically known shape; '
                    + 'declare properties or an additionalProperties schema',
                    pointer,
                );
            }
            return z.record(z.string(), this.visit(additional, additionalPointer, depth + 1));
        }
        if (!isRecord(properties)) {
            this.fail('properties must be an object', join(pointer, 'properties'));
        }

        const required = this.requiredNames(node, pointer);
        const shape: Record<string, ZodType> = {};
        for (const name of Object.keys(properties).sort()) {
            if (FORBIDDEN_PROPERTY_NAMES.has(name)) {
                this.fail(
                    `property name "${name}" is not allowed`,
                    join(pointer, 'properties', name),
                );
            }
            const field = this.visit(
                properties[name],
                join(pointer, 'properties', name),
                depth + 1,
            );
            shape[name] = required.has(name) ? field : field.optional();
        }

        if (additional === false) return z.strictObject(shape);
        if (additional === true || isEmptyRecord(additional)) return z.looseObject(shape);
        return z.object(shape).catchall(this.visit(additional, additionalPointer, depth + 1));
    }

    private requiredNames(
        node: Readonly<Record<string, unknown>>,
        pointer: string,
    ): ReadonlySet<string> {
        const required = node.required;
        if (required === undefined) return new Set();
        if (!Array.isArray(required)) {
            this.fail('required must be an array', join(pointer, 'required'));
        }
        const names = new Set<string>();
        required.forEach((name, index) => {
            if (typeof name !== 'string') {
                this.fail('required entries must be strings', join(pointer, 'required', String(index)));
            }
            names.add(name);
        });
        return names;
    }
}

function unionOf(members: readonly ZodType[]): ZodType {
    if (members.length === 1) return members[0];
    return z.union([...members] as [ZodType, ZodType, ...ZodType[]]);
}

function isBareNullSchema(value: unknown): boolean {
    if (!isRecord(value)) return false;
    return Object.keys(value).every(
        (keyword) => keyword === 'type' || IGNORED_KEYWORDS.has(keyword),
    ) && value.type === 'null';
}

function isEmptyRecord(value: unknown): boolean {
    return isRecord(value) && Object.keys(value).length === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function join(pointer: string, ...segments: readonly string[]): string {
    return segments.reduce(
        (current, segment) => `${current}/${segment.replace(/~/gu, '~0').replace(/\//gu, '~1')}`,
        pointer,
    );
}

function decodePointer(pointer: string, onInvalid: () => never): string {
    if (
        (pointer !== '' && !pointer.startsWith('/'))
        || /~(?![01])/u.test(pointer)
    ) {
        onInvalid();
    }
    return pointer;
}

function resolvePointer(
    root: Readonly<Record<string, unknown>>,
    pointer: string,
): unknown {
    if (pointer === '') return root;
    let current: unknown = root;
    for (const raw of pointer.slice(1).split('/')) {
        const segment = raw.replace(/~1/gu, '/').replace(/~0/gu, '~');
        if (Array.isArray(current)) {
            if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return undefined;
            const index = Number(segment);
            if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
            current = current[index];
            continue;
        }
        if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
            return undefined;
        }
        current = current[segment];
    }
    return current;
}

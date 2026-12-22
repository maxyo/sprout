import {z} from 'zod';

const MAX_PATH_LENGTH = 160;
export const MEMORY_SUBJECT_REFERENCE_EXPECTATION = 'current_user, an exact registered subject:aN author token, an existing {entity,id} node reference, or a same-batch {candidateRef}';
export const MEMORY_AUTHOR_REFERENCE_EXPECTATION = 'an exact registered subject:aN author token';
const SAFE_PATH = /^\$(?:(?:\.(?:[A-Za-z][A-Za-z0-9_-]{0,63}|<field>))|(?:\[[0-9]+\])){0,12}$/u;
const SAFE_CODES = new Set([
    'canonical_contract_invalid',
    'invalid_json',
    'schema_custom',
    'schema_invalid',
    'schema_invalid_element',
    'schema_invalid_format',
    'schema_invalid_key',
    'schema_invalid_type',
    'schema_invalid_union',
    'schema_invalid_value',
    'schema_not_multiple_of',
    'schema_too_big',
    'schema_too_small',
    'schema_unrecognized_keys',
    'wire_batch_too_large',
    'wire_catalog_too_large',
    'wire_duplicate_payload_key',
    'wire_empty_catalog',
    'wire_invalid_payload_json',
    'wire_payload_not_object',
    'wire_payload_too_large',
    'wire_schema_too_large',
    'wire_unsupported_catalog',
]);
const SAFE_EXPECTATIONS = new Set([
    MEMORY_SUBJECT_REFERENCE_EXPECTATION,
    MEMORY_AUTHOR_REFERENCE_EXPECTATION,
    'a batch within the configured byte limit',
    'a declared enum or literal',
    'a declared object key',
    'a declared collection element',
    'a payload within the configured byte limit',
    'a JSON object with unique keys',
    'JSON text decoding to one object',
    'one JSON object matching the declared response contract',
    'one declared union branch',
    'only declared object keys',
    'the configured maximum',
    'the configured minimum',
    'the declared compact wire contract',
    'the declared field format',
    'the declared field type',
    'the declared memory candidate constraint',
    'the declared memory candidate contract',
    'the declared numeric multiple',
    'valid JSON text for one payload object',
]);
export const MemoryFormationValidationIssueSchema = z.object({
    path: z.string().max(MAX_PATH_LENGTH).regex(SAFE_PATH),
    code: z.string().refine((value) => SAFE_CODES.has(value)),
    expected: z.string().refine((value) => SAFE_EXPECTATIONS.has(value)),
}).strict();

export const MemoryFormationValidationIssuesSchema = z.array(MemoryFormationValidationIssueSchema)
    .max(4)
    .refine((issues) => Buffer.byteLength(JSON.stringify(issues)) <= 768);

export type MemoryFormationValidationIssue = z.infer<typeof MemoryFormationValidationIssueSchema>;

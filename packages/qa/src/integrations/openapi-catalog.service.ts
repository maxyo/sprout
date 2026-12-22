import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {compileErrors, dereference, validate} from '@readme/openapi-parser';
import Ajv, {type ErrorObject} from 'ajv';
import {load as loadYaml} from 'js-yaml';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
} from '@sprout/sdk/package';
import {
    OpenApiOperationSchema,
    OpenApiSearchResultSchema,
    type OpenApiInvocation,
    type OpenApiOperation,
} from '../contracts/openapi';
import {resolveTargetUrl, type HttpTargetConfig} from '../contracts/http-target';
import type {HttpCallRequest} from './http-target.service';

const SPEC_MAX_BYTES = 2 * 1024 * 1024;
const OPERATION_LIMIT = 400;
const SUPPORTED_METHODS = new Set([
    'get',
    'head',
    'options',
    'post',
    'put',
    'patch',
    'delete',
]);

type HostInvoker = Readonly<{
    invoke(request: Readonly<{
        capability: string;
        operation: string;
        input: unknown;
    }>): Promise<unknown>;
}>;

export type OpenApiCatalog = Readonly<{
    digest: string;
    title: string;
    version: string;
    operations: readonly OpenApiOperation[];
    servers: readonly string[];
    securitySchemes: readonly OpenApiSecurityScheme[];
}>;

export type OpenApiSecurityScheme = Readonly<{
    name: string;
    type: string;
    scheme: string | null;
    location: string | null;
    parameterName: string | null;
    bearerFormat: string | null;
}>;

type JsonRecord = Record<string, unknown>;

@Injectable()
export class OpenApiCatalogService {
    private readonly ajv = new Ajv({
        allErrors: true,
        strict: false,
        validateFormats: false,
    });

    async load(config: HttpTargetConfig, host: HostInvoker): Promise<OpenApiCatalog> {
        return this.loadFromSwagger(config.swaggerUrl, config.httpTimeoutMs, host);
    }

    async loadFromSwagger(
        swaggerUrl: string,
        httpTimeoutMs: number,
        host: HostInvoker,
    ): Promise<OpenApiCatalog> {
        const response = SproutIntegrationHttpResponseSchema.parse(
            await host.invoke({
                capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                input: SproutIntegrationHttpRequestSchema.parse({
                    url: swaggerUrl,
                    method: 'GET',
                    headers: {accept: 'application/json, application/yaml, text/yaml'},
                    timeoutMs: httpTimeoutMs,
                }),
            }),
        );
        if (response.status < 200 || response.status >= 300) {
            throw new TypeError(`Swagger URL returned HTTP ${response.status}.`);
        }
        if (Buffer.byteLength(response.body, 'utf8') > SPEC_MAX_BYTES) {
            throw new TypeError(`Swagger document exceeds ${SPEC_MAX_BYTES} bytes.`);
        }

        const raw = normalizeSchemaCompatibility(parseDocument(response.body));
        assertInternalReferences(raw);
        let circularReference: string | null = null;
        const options = {
            resolve: {external: false, file: false},
            dereference: {
                circular: 'ignore' as const,
                onCircular(path: string) {
                    circularReference ??= path;
                },
            },
            timeoutMs: 5_000,
        };
        let validation: Awaited<ReturnType<typeof validate>>;
        try {
            validation = await validate(raw as never, options);
        } catch (error) {
            throw new TypeError(
                `Invalid Swagger/OpenAPI document: ${errorMessage(error)}`,
                {cause: error},
            );
        }
        if (!validation.valid) {
            throw new TypeError(
                `Invalid Swagger/OpenAPI document: ${compileErrors(validation)}`,
            );
        }
        if (circularReference !== null) {
            throw new TypeError(
                `Swagger/OpenAPI document contains a circular $ref: ${String(circularReference)}`,
            );
        }
        let document: JsonRecord;
        try {
            document = asRecord(await dereference(raw as never, options));
        } catch (error) {
            throw new TypeError(
                `Invalid Swagger/OpenAPI document: ${errorMessage(error)}`,
                {cause: error},
            );
        }
        const operations = normalizeOperations(document);
        const identity = {
            title: stringValue(asRecord(document.info).title).slice(0, 500),
            version: stringValue(asRecord(document.info).version).slice(0, 128),
            operations,
        };
        return {
            digest: digestOf(identity),
            ...identity,
            servers: normalizeServers(document, swaggerUrl),
            securitySchemes: normalizeSecuritySchemes(document),
        };
    }

    search(catalog: OpenApiCatalog, query: string, limit: number) {
        const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
        const matches = catalog.operations.filter((operation) => {
            if (terms.length === 0) return true;
            const haystack = [
                operation.operationKey,
                operation.operationId ?? '',
                operation.summary,
                operation.description,
                ...operation.tags,
            ].join(' ').toLowerCase();
            return terms.every((term) => haystack.includes(term));
        }).slice(0, limit).map(summaryOf);
        return OpenApiSearchResultSchema.parse({
            contractDigest: catalog.digest,
            title: catalog.title,
            version: catalog.version,
            totalOperations: catalog.operations.length,
            matches,
        });
    }

    operation(catalog: OpenApiCatalog, operationKey: string): OpenApiOperation {
        const operation = catalog.operations.find((candidate) =>
            candidate.operationKey === operationKey
        );
        if (operation === undefined) {
            throw new TypeError(`OpenAPI operation not found: ${operationKey}`);
        }
        return operation;
    }

    prepareCall(
        config: HttpTargetConfig,
        catalog: OpenApiCatalog,
        input: OpenApiInvocation,
        expectedStateChanging: boolean,
    ): HttpCallRequest {
        if (input.contractDigest !== catalog.digest) {
            throw new TypeError(
                `OpenAPI contract changed: expected ${input.contractDigest}, current ${catalog.digest}.`,
            );
        }
        const operation = this.operation(catalog, input.operationKey);
        if (operation.stateChanging !== expectedStateChanging) {
            throw new TypeError(
                `Operation ${operation.operationKey} must use the ${
                    operation.stateChanging ? 'mutating' : 'read-only'} OpenAPI tool.`,
            );
        }
        assertKnownArguments(operation, input);

        let path = operation.path;
        const query: Record<string, string[]> = {};
        const headers: Record<string, string> = {};
        for (const parameter of operation.parameters) {
            const source = parameter.in === 'path'
                ? input.path
                : parameter.in === 'query'
                    ? input.query
                    : parameter.in === 'header'
                        ? input.headers
                        : {};
            const value = source[parameter.name];
            if (value === undefined) {
                if (parameter.required) {
                    throw new TypeError(
                        `Missing required ${parameter.in} parameter "${parameter.name}".`,
                    );
                }
                continue;
            }
            assertSchemaValue(this.ajv, parameter.schema, value, parameter.name);
            if (parameter.in === 'path') {
                path = path.replace(
                    `{${parameter.name}}`,
                    encodeURIComponent(serializeSimple(value)),
                );
            } else if (parameter.in === 'query') {
                appendQuery(query, parameter.name, value, parameter.explode);
            } else if (parameter.in === 'header') {
                headers[parameter.name] = serializeSimple(value);
            } else {
                throw new TypeError('Cookie parameters are not supported by the QA integration.');
            }
        }
        if (/\{[^}]+\}/u.test(path)) {
            throw new TypeError(`Not all path parameters were supplied for ${operation.operationKey}.`);
        }

        const body = serializeBody(this.ajv, operation, input.body, input.contentType);
        if (body.contentType !== null) headers['content-type'] = body.contentType;
        return {
            operationKey: operation.operationKey,
            operationId: operation.operationId,
            contractDigest: catalog.digest,
            method: operation.method,
            url: resolveTargetUrl(config, path),
            query,
            headers,
            ...(body.value === undefined ? {} : {body: body.value}),
            intent: input.intent,
            maxResponseBytes: input.maxResponseBytes,
            timeoutMs: input.timeoutMs,
        };
    }
}

function normalizeServers(document: JsonRecord, swaggerUrl: string): string[] {
    const servers = arrayValue(document.servers).map(asRecord).flatMap((server) => {
        let value = stringValue(server.url);
        const variables = isRecord(server.variables) ? server.variables : {};
        for (const [name, variable] of Object.entries(variables)) {
            value = value.replaceAll(`{${name}}`, stringValue(asRecord(variable).default));
        }
        try {
            return [new URL(value, swaggerUrl).toString().replace(/\/$/u, '')];
        } catch {
            return [];
        }
    });
    if (servers.length > 0) return [...new Set(servers)];
    return [new URL(swaggerUrl).origin];
}

function normalizeSecuritySchemes(document: JsonRecord): OpenApiSecurityScheme[] {
    const components = isRecord(document.components) ? document.components : {};
    const candidate = document.swagger === '2.0'
        ? document.securityDefinitions
        : components.securitySchemes;
    const source = isRecord(candidate) ? candidate : {};
    return Object.keys(source).sort().map((name) => {
        const scheme = asRecord(source[name]);
        return {
            name,
            type: stringValue(scheme.type),
            scheme: nullableTrimmedString(scheme.scheme, 128),
            location: nullableTrimmedString(scheme.in, 128),
            parameterName: nullableTrimmedString(scheme.name, 256),
            bearerFormat: nullableTrimmedString(scheme.bearerFormat, 128),
        };
    });
}

function parseDocument(body: string): JsonRecord {
    let value: unknown;
    try {
        value = loadYaml(body, {json: true});
    } catch (error) {
        throw new TypeError(
            `Swagger document is not valid JSON or YAML: ${errorMessage(error)}`,
        );
    }
    return asRecord(value);
}

function normalizeSchemaCompatibility(value: JsonRecord): JsonRecord {
    const normalize = (candidate: unknown): unknown => {
        if (Array.isArray(candidate)) return candidate.map(normalize);
        if (!isRecord(candidate)) return candidate;
        const normalized = Object.fromEntries(
            Object.entries(candidate).map(([key, item]) => [key, normalize(item)]),
        );
        if (
            normalized.required === false
            && isSchemaObject(normalized)
            && !isParameterObject(normalized)
        ) {
            delete normalized.required;
        }
        return normalized;
    };
    return asRecord(normalize(value));
}

function isSchemaObject(value: JsonRecord): boolean {
    return [
        '$ref',
        'type',
        'properties',
        'items',
        'allOf',
        'oneOf',
        'anyOf',
        'not',
        'enum',
        'nullable',
        'additionalProperties',
    ].some((key) => value[key] !== undefined);
}

function isParameterObject(value: JsonRecord): boolean {
    return typeof value.name === 'string' && typeof value.in === 'string';
}

function assertInternalReferences(value: unknown): void {
    const visited = new WeakSet<object>();
    const visit = (candidate: unknown): void => {
        if (candidate === null || typeof candidate !== 'object') return;
        if (visited.has(candidate)) return;
        visited.add(candidate);
        if (Array.isArray(candidate)) {
            for (const item of candidate) visit(item);
            return;
        }
        for (const [key, item] of Object.entries(candidate as JsonRecord)) {
            if (key === '$ref' && (typeof item !== 'string' || !item.startsWith('#/'))) {
                throw new TypeError('Swagger document contains an external $ref.');
            }
            visit(item);
        }
    };
    visit(value);
}

function normalizeOperations(document: JsonRecord): OpenApiOperation[] {
    const paths = asRecord(document.paths);
    const operations: OpenApiOperation[] = [];
    const swagger2 = document.swagger === '2.0';
    for (const path of Object.keys(paths).sort()) {
        if (!path.startsWith('/')) throw new TypeError(`OpenAPI path must start with "/": ${path}`);
        const pathItem = asRecord(paths[path]);
        const inheritedParameters = arrayValue(pathItem.parameters);
        for (const method of Object.keys(pathItem).sort()) {
            if (!SUPPORTED_METHODS.has(method.toLowerCase())) continue;
            const rawOperation = asRecord(pathItem[method]);
            const parameters = mergeParameters(
                inheritedParameters,
                arrayValue(rawOperation.parameters),
            );
            const normalizedParameters = parameters
                .filter((parameter) => asRecord(parameter).in !== 'body'
                    && asRecord(parameter).in !== 'formData')
                .map(normalizeParameter);
            const requestBody = swagger2
                ? normalizeSwagger2Body(document, rawOperation, parameters)
                : normalizeOpenApiBody(rawOperation.requestBody);
            const upperMethod = method.toUpperCase();
            const operation = OpenApiOperationSchema.parse({
                operationKey: `${upperMethod} ${path}`,
                operationId: nullableTrimmedString(rawOperation.operationId, 512),
                method: upperMethod,
                path,
                summary: stringValue(rawOperation.summary).slice(0, 1_000),
                description: stringValue(rawOperation.description).slice(0, 8_000),
                tags: arrayValue(rawOperation.tags)
                    .map((tag) => stringValue(tag).slice(0, 128))
                    .filter(Boolean)
                    .slice(0, 64),
                stateChanging: !['GET', 'HEAD', 'OPTIONS'].includes(upperMethod),
                parameters: normalizedParameters,
                requestBody,
                responseStatuses: Object.keys(asRecord(rawOperation.responses)).slice(0, 128),
            });
            operations.push(operation);
            if (operations.length > OPERATION_LIMIT) {
                throw new TypeError(`Swagger document exceeds ${OPERATION_LIMIT} operations.`);
            }
        }
    }
    if (operations.length === 0) {
        throw new TypeError('Swagger/OpenAPI document contains no supported operations.');
    }
    const keys = operations.map(({operationKey}) => operationKey);
    if (new Set(keys).size !== keys.length) {
        throw new TypeError('Swagger/OpenAPI document contains duplicate operations.');
    }
    return operations;
}

function mergeParameters(inherited: unknown[], own: unknown[]): unknown[] {
    const merged = new Map<string, unknown>();
    for (const parameter of [...inherited, ...own]) {
        const record = asRecord(parameter);
        merged.set(`${stringValue(record.in)}:${stringValue(record.name)}`, record);
    }
    return [...merged.values()];
}

function normalizeParameter(value: unknown) {
    const parameter = asRecord(value);
    const location = stringValue(parameter.in);
    if (!['path', 'query', 'header', 'cookie'].includes(location)) {
        throw new TypeError(`Unsupported OpenAPI parameter location: ${location}`);
    }
    const style = stringValue(parameter.style)
        || (location === 'query' || location === 'cookie' ? 'form' : 'simple');
    const explode = typeof parameter.explode === 'boolean'
        ? parameter.explode
        : style === 'form';
    return {
        name: stringValue(parameter.name),
        in: location,
        required: location === 'path' || parameter.required === true,
        description: stringValue(parameter.description).slice(0, 2_000),
        style,
        explode,
        schema: parameterSchema(parameter),
    };
}

function parameterSchema(parameter: JsonRecord): JsonRecord {
    if (isRecord(parameter.schema)) return parameter.schema;
    const schema: JsonRecord = {};
    for (const key of ['type', 'format', 'items', 'enum', 'default', 'nullable', 'minimum', 'maximum']) {
        if (parameter[key] !== undefined) schema[key] = parameter[key];
    }
    return schema;
}

function normalizeOpenApiBody(value: unknown) {
    if (!isRecord(value)) return null;
    const content: Record<string, JsonRecord> = {};
    for (const [contentType, media] of Object.entries(asRecord(value.content))) {
        const schema = asRecord(asRecord(media).schema);
        content[contentType] = schema;
    }
    return {required: value.required === true, content};
}

function normalizeSwagger2Body(
    document: JsonRecord,
    operation: JsonRecord,
    parameters: unknown[],
) {
    const bodyParameter = parameters.map(asRecord).find(({in: location}) => location === 'body');
    if (bodyParameter !== undefined) {
        const consumes = stringArray(operation.consumes).length > 0
            ? stringArray(operation.consumes)
            : stringArray(document.consumes);
        const contentTypes = consumes.length > 0 ? consumes : ['application/json'];
        return {
            required: bodyParameter.required === true,
            content: Object.fromEntries(contentTypes.map((contentType) => [
                contentType,
                asRecord(bodyParameter.schema),
            ])),
        };
    }
    const formParameters = parameters.map(asRecord).filter(({in: location}) =>
        location === 'formData'
    );
    if (formParameters.length === 0) return null;
    const properties: Record<string, JsonRecord> = {};
    const required: string[] = [];
    for (const parameter of formParameters) {
        const name = stringValue(parameter.name);
        properties[name] = parameterSchema(parameter);
        if (parameter.required === true) required.push(name);
    }
    return {
        required: required.length > 0,
        content: {
            'application/x-www-form-urlencoded': {
                type: 'object',
                properties,
                ...(required.length === 0 ? {} : {required}),
                additionalProperties: false,
            },
        },
    };
}

function assertKnownArguments(operation: OpenApiOperation, input: OpenApiInvocation): void {
    const expected = new Map(operation.parameters.map((parameter) => [
        parameter.in,
        new Set(operation.parameters
            .filter((candidate) => candidate.in === parameter.in)
            .map(({name}) => name)),
    ]));
    for (const [location, values] of [
        ['path', input.path],
        ['query', input.query],
        ['header', input.headers],
    ] as const) {
        for (const name of Object.keys(values)) {
            if (expected.get(location)?.has(name) === true) continue;
            throw new TypeError(`Unknown ${location} parameter "${name}" for ${operation.operationKey}.`);
        }
    }
    const cookie = operation.parameters.find((parameter) =>
        parameter.in === 'cookie' && parameter.required
    );
    if (cookie !== undefined) {
        throw new TypeError(
            `Operation requires cookie parameter "${cookie.name}", which QA forbids.`,
        );
    }
}

function assertSchemaValue(
    ajv: Ajv,
    schema: JsonRecord,
    value: unknown,
    label: string,
): void {
    const validator = ajv.compile(schema);
    if (validator(value)) return;
    throw new TypeError(`Invalid value for "${label}": ${formatAjvErrors(validator.errors)}`);
}

function serializeBody(
    ajv: Ajv,
    operation: OpenApiOperation,
    body: OpenApiInvocation['body'],
    requestedContentType: string | null,
): {contentType: string | null; value?: string} {
    if (operation.requestBody === null) {
        if (body !== null) throw new TypeError(`${operation.operationKey} does not accept a body.`);
        return {contentType: null};
    }
    if (body === null) {
        if (operation.requestBody.required) {
            throw new TypeError(`${operation.operationKey} requires a request body.`);
        }
        return {contentType: null};
    }
    const contentTypes = Object.keys(operation.requestBody.content).sort();
    const contentType = requestedContentType ?? contentTypes[0];
    const schema = contentType === undefined
        ? undefined
        : operation.requestBody.content[contentType];
    if (contentType === undefined || schema === undefined) {
        throw new TypeError(
            `Unsupported contentType for ${operation.operationKey}: ${requestedContentType ?? '(none)'}.`,
        );
    }
    assertSchemaValue(ajv, schema, body, 'body');
    if (contentType === 'application/x-www-form-urlencoded') {
        if (!isRecord(body)) throw new TypeError('Form request body must be an object.');
        const form = new URLSearchParams();
        for (const key of Object.keys(body).sort()) {
            const value = body[key];
            if (Array.isArray(value)) {
                for (const item of value) form.append(key, serializeSimple(item));
            } else {
                form.append(key, serializeSimple(value));
            }
        }
        return {contentType, value: form.toString()};
    }
    if (contentType.startsWith('text/') && typeof body === 'string') {
        return {contentType, value: body};
    }
    return {contentType, value: JSON.stringify(body)};
}

function appendQuery(
    query: Record<string, string[]>,
    name: string,
    value: unknown,
    explode: boolean,
): void {
    if (Array.isArray(value)) {
        query[name] = explode
            ? value.map(serializeSimple)
            : [value.map(serializeSimple).join(',')];
        return;
    }
    if (isRecord(value)) {
        if (explode) {
            for (const key of Object.keys(value).sort()) {
                query[key] = [serializeSimple(value[key])];
            }
        } else {
            query[name] = [Object.keys(value).sort()
                .flatMap((key) => [key, serializeSimple(value[key])]).join(',')];
        }
        return;
    }
    query[name] = [serializeSimple(value)];
}

function serializeSimple(value: unknown): string {
    if (value === null) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (Array.isArray(value)) return value.map(serializeSimple).join(',');
    if (isRecord(value)) {
        return Object.keys(value).sort()
            .flatMap((key) => [key, serializeSimple(value[key])]).join(',');
    }
    throw new TypeError('OpenAPI parameter values must be JSON values.');
}

function summaryOf(operation: OpenApiOperation) {
    const {description, parameters, requestBody, responseStatuses, ...summary} = operation;
    void description;
    void parameters;
    void requestBody;
    void responseStatuses;
    return summary;
}

function digestOf(value: unknown): string {
    return `sha256:${createHash('sha256').update(stableJson(value), 'utf8').digest('hex')}`;
}

function stableJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    return `{${Object.entries(value as JsonRecord)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
        .join(',')}}`;
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
    return (errors ?? []).slice(0, 5)
        .map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`)
        .join('; ');
}

function nullableTrimmedString(value: unknown, max: number): string | null {
    const text = stringValue(value).trim();
    return text.length === 0 ? null : text.slice(0, max);
}

function stringArray(value: unknown): string[] {
    return arrayValue(value).map(stringValue).filter(Boolean);
}

function stringValue(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function arrayValue(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): JsonRecord {
    if (!isRecord(value)) throw new TypeError('Swagger/OpenAPI value must be an object.');
    return value;
}

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

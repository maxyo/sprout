import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {createDocument, type ZodOpenApiPathsObject} from 'zod-openapi';
import {z} from 'zod';
import {PanelErrorSchema, type PanelOperation} from './panel-http-contract';

const operationSchema = z.object({
    method: z.enum(['get', 'post', 'patch', 'delete', 'put']),
    path: z.string().startsWith('/api/panel/'), operationId: z.string(), summary: z.string(),
    query: z.instanceof(z.ZodType).optional(), params: z.instanceof(z.ZodType).optional(),
    body: z.instanceof(z.ZodType).optional(), response: z.instanceof(z.ZodType), public: z.boolean().optional(),
});

async function collectOperations(directory: string): Promise<PanelOperation[]> {
    const extension = __filename.endsWith('.ts') ? '.ts' : '.js';
    const operations: PanelOperation[] = [];
    for (const entry of readdirSync(directory, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        const file = join(directory, entry.name);
        if (entry.isDirectory()) operations.push(...await collectOperations(file));
        else if (entry.name.endsWith(`.contracts${extension}`)) {
            const moduleExports: unknown = await import(file);
            if (!moduleExports || typeof moduleExports !== 'object') continue;
            for (const [name, value] of Object.entries(moduleExports)) {
                if (name.endsWith('Operations')) operations.push(...z.array(operationSchema).parse(value));
            }
        }
    }
    return operations;
}

export async function buildPanelOpenApi(): Promise<ReturnType<typeof createDocument>> {
    const paths: ZodOpenApiPathsObject = {};
    const ids = new Set<string>();
    for (const operation of await collectOperations(__dirname)) {
        if (ids.has(operation.operationId)) throw new Error(`Duplicate panel operation: ${operation.operationId}`);
        ids.add(operation.operationId);
        paths[operation.path] ??= {};
        if (paths[operation.path][operation.method]) throw new Error(`Duplicate panel route: ${operation.path}`);
        paths[operation.path][operation.method] = {
            operationId: operation.operationId,
            summary: operation.summary,
            tags: [operation.path.split('/')[3] ?? 'panel'],
            security: operation.public ? [] : [{panelSession: []}],
            requestParams: {
                ...(operation.query instanceof z.ZodObject ? {query: operation.query} : {}),
                ...(operation.params instanceof z.ZodObject ? {path: operation.params} : {}),
            },
            ...(operation.body ? {requestBody: {required: true, content: {'application/json': {schema: operation.body}}}} : {}),
            responses: {
                '200': {description: 'Success', content: {'application/json': {schema: operation.response}}},
                ...Object.fromEntries([400, 401, 403, 404, 409, 413, 422, 429, 500].map(status => [String(status), {
                    description: 'Operation failed', content: {'application/json': {schema: PanelErrorSchema}},
                }])),
            },
        };
    }
    return createDocument({openapi: '3.1.0', info: {title: 'Sprout Panel API', version: '1.0.0'}, paths,
        components: {securitySchemes: {panelSession: {type: 'apiKey', in: 'cookie', name: 'sprout_panel_session'}}}});
}

if (require.main === module) {
    void buildPanelOpenApi().then(document => {
        const destination = resolve(process.env.PANEL_OPENAPI_OUTPUT ?? 'docs/api/panel.openapi.json');
        mkdirSync(dirname(destination), {recursive: true});
        writeFileSync(destination, `${JSON.stringify(document, null, 2)}\n`);
        process.stdout.write(`Panel OpenAPI: ${Object.keys(document.paths ?? {}).length} routes\n`);
    }).catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}

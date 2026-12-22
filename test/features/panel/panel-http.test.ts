import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BadRequestException, Controller, Get, Module, type MiddlewareConsumer, type NestModule} from '@nestjs/common';
import {APP_FILTER} from '@nestjs/core';
import {Test} from '@nestjs/testing';
import {z} from 'zod';
import {PanelHttpExceptionFilter, PanelResponseHeadersMiddleware} from '../../../src/features/panel/panel-http.filter';
import {PanelErrorSchema} from '../../../src/features/panel/panel-http-contract';
import {buildPanelOpenApi} from '../../../src/features/panel/panel-openapi.cli';

@Controller()
class HttpFixtureController {
    @Get('api/panel/test/validation') validation(): never {throw new BadRequestException({code: 'invalid_request', message: 'Invalid input', fields: [{path: 'name', message: 'Required'}]});}
    @Get('api/panel/test/unknown') unknown(): never {throw new Error('private-secret');}
    @Get('api/panel/test/schema') schema(): unknown {return z.strictObject({name: z.string()}).parse({});}
    @Get('api/panel/test/ok') ok() {return {ok: true};}
    @Get('outside') outside(): never {throw new BadRequestException('Existing error');}
}
@Module({controllers: [HttpFixtureController], providers: [{provide: APP_FILTER, useClass: PanelHttpExceptionFilter}]})
class HttpFixtureModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {consumer.apply(PanelResponseHeadersMiddleware).forRoutes('api/panel/{*path}');}
}

void test('panel HTTP errors conform to generated contracts, hide internal data and disable caching', async t => {
    const module = await Test.createTestingModule({imports: [HttpFixtureModule]}).compile();
    const app = module.createNestApplication({logger: false});
    await app.listen(0, '127.0.0.1');
    t.after(() => app.close());
    const origin = await app.getUrl();
    const invalid = await fetch(`${origin}/api/panel/test/validation`);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
    const body = PanelErrorSchema.parse(await invalid.json());
    assert.deepEqual(body, {code: 'invalid_request', message: 'Invalid input', fields: [{path: 'name', message: 'Required'}]});
    const unknown = await fetch(`${origin}/api/panel/test/unknown`);
    assert.equal(unknown.status, 500);
    const errorText = await unknown.text();
    assert.ok(!errorText.includes('private-secret'));
    PanelErrorSchema.parse(JSON.parse(errorText));
    const schema = await fetch(`${origin}/api/panel/test/schema`);
    assert.equal(schema.status, 400);
    assert.equal(PanelErrorSchema.parse(await schema.json()).fields?.[0]?.path, 'name');
    const ok = await fetch(`${origin}/api/panel/test/ok`);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    const outside = await fetch(`${origin}/outside`);
    assert.equal(outside.status, 400);
    assert.deepEqual(await outside.json(), {message: 'Existing error', error: 'Bad Request', statusCode: 400});
});

void test('OpenAPI generation is deterministic and all protected operations declare cookie authentication', async () => {
    const document = await buildPanelOpenApi();
    assert.deepEqual(await buildPanelOpenApi(), document);
    assert.equal(document.openapi, '3.1.0');
    assert.ok(document.paths);
    for (const [path, item] of Object.entries(document.paths)) {
        assert.ok(path.startsWith('/api/panel/'));
        assert.ok(item);
        for (const method of ['get', 'post', 'patch', 'delete', 'put'] as const) {
            const operation = item[method];
            if (!operation) continue;
            assert.ok(operation.operationId);
            assert.ok(operation.responses?.['200']);
            const publicLogin = method === 'post' && ['/api/panel/auth/exchange', '/api/panel/auth/password/login'].includes(path);
            assert.deepEqual(operation.security, publicLogin ? [] : [{panelSession: []}]);
        }
    }
});

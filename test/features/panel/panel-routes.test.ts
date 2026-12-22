import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Controller, Get, Post, type INestApplication} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {AppConfig} from '../../../src/platform/config/app.config';
import {ApplicationInfoService} from '../../../src/features/diagnostics/application-info.service';
import {PanelAppController} from '../../../src/features/panel/panel-app.controller';
import {PanelBootstrapController} from '../../../src/features/panel/panel-bootstrap.controller';
import {PANEL_ASSETS_DIRECTORY} from '../../../src/features/panel/panel.tokens';
import {createAppConfig} from '../../helpers/config.helper';

const INDEX_MARKER = '<!doctype html><title>panel-under-test</title>';

/** Stand-ins for the routes that existed before the panel and must keep working. */
@Controller('health')
class ExistingHealthController {
  @Get('live')
  live(): {status: string} {
    return {status: 'up'};
  }
}

@Controller()
class ExistingMetricsController {
  @Get('metrics')
  metrics(): string {
    return 'sprout_operations_total 1';
  }
}

@Controller('webhooks')
class ExistingWebhookController {
  @Post(':provider/:connectionRef')
  receive(): {received: boolean} {
    return {received: true};
  }
}

@Controller('auth/integrations')
class ExistingAuthCallbackController {
  @Get('callback')
  callback(): string {
    return 'oauth-callback';
  }
}

function panelBundleDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'sprout-panel-'));
  writeFileSync(path.join(directory, 'index.html'), INDEX_MARKER);
  return directory;
}

async function startApp(options: {enabled: boolean; assetsDirectory: string}): Promise<{
  app: INestApplication;
  origin: string;
}> {
  const moduleRef = await Test.createTestingModule({
    controllers: [
      PanelBootstrapController,
      PanelAppController,
      ExistingHealthController,
      ExistingMetricsController,
      ExistingWebhookController,
      ExistingAuthCallbackController,
    ],
    providers: [
      {provide: AppConfig, useValue: createAppConfig({panelEnabled: options.enabled, appVersion: '9.9.9'})},
      {provide: PANEL_ASSETS_DIRECTORY, useValue: options.assetsDirectory},
      ApplicationInfoService,
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  await app.listen(0);
  const url = await app.getUrl();
  return {app, origin: url.replace('[::1]', '127.0.0.1')};
}

void test('panel serves the SPA shell at /panel and on deep links without shadowing existing routes', async (t) => {
  const assetsDirectory = panelBundleDirectory();
  const {app, origin} = await startApp({enabled: true, assetsDirectory});
  t.after(async () => {
    await app.close();
  });

  const root = await fetch(`${origin}/panel`);
  assert.equal(root.status, 200);
  assert.equal(await root.text(), INDEX_MARKER);
  assert.equal(root.headers.get('cache-control'), 'no-store');

  const deepLink = await fetch(`${origin}/panel/workflows/some-run-id?tab=steps`);
  assert.equal(deepLink.status, 200, 'Express 5 requires a named wildcard for the history fallback');
  assert.equal(await deepLink.text(), INDEX_MARKER);

  const bootstrap = await fetch(`${origin}/api/panel/bootstrap`);
  assert.equal(bootstrap.status, 200);
  assert.equal(((await bootstrap.json()) as {version: string}).version, '9.9.9');

  const health = await fetch(`${origin}/health/live`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {status: 'up'});

  const metrics = await fetch(`${origin}/metrics`);
  assert.equal(metrics.status, 200);
  assert.equal(await metrics.text(), 'sprout_operations_total 1');

  const webhook = await fetch(`${origin}/webhooks/github/conn-1`, {method: 'POST'});
  assert.equal(webhook.status, 201);

  const callback = await fetch(`${origin}/auth/integrations/callback?code=x`);
  assert.equal(callback.status, 200);
  assert.equal(await callback.text(), 'oauth-callback');
});

void test('panel routes stay closed while panel.enabled is false', async (t) => {
  const assetsDirectory = panelBundleDirectory();
  const {app, origin} = await startApp({enabled: false, assetsDirectory});
  t.after(async () => {
    await app.close();
  });

  assert.equal((await fetch(`${origin}/panel`)).status, 404);
  assert.equal((await fetch(`${origin}/panel/settings`)).status, 404);
  assert.equal((await fetch(`${origin}/api/panel/bootstrap`)).status, 404);
  assert.equal((await fetch(`${origin}/health/live`)).status, 200);
});

void test('panel reports missing bundle as 404 instead of crashing', async (t) => {
  const missingDirectory = path.join(tmpdir(), 'sprout-panel-does-not-exist');
  const {app, origin} = await startApp({enabled: true, assetsDirectory: missingDirectory});
  t.after(async () => {
    await app.close();
  });

  assert.equal((await fetch(`${origin}/panel`)).status, 404);
});

void test('panel deep links work when its bundle has a hidden checkout parent', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sprout-panel-hidden-'));
  const assetsDirectory = path.join(directory, '.workspace', 'dist', 'panel');
  mkdirSync(assetsDirectory, {recursive: true});
  writeFileSync(path.join(assetsDirectory, 'index.html'), INDEX_MARKER);
  const {app, origin} = await startApp({enabled: true, assetsDirectory});
  t.after(() => app.close());
  for (const route of ['/panel', '/panel/workflows', '/panel/workflows/catalog/scm%2Freview']) {
    const response = await fetch(`${origin}${route}`);
    assert.equal(response.status, 200, route);
    assert.equal(await response.text(), INDEX_MARKER);
  }
});

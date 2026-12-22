import {Controller, Get, Logger, Query, Res} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import type {ServerResponse} from 'node:http';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {IntegrationCredentialService} from './integration-credential.service';

export type IntegrationAuthCompletedEvent = {
    userId: string;
    provider: IntegrationProvider;
};

@Controller('auth/integrations')
export class AuthCallbackController {
    private readonly logger = new Logger(AuthCallbackController.name);

    constructor(
        private readonly credentials: IntegrationCredentialService,
        private readonly events: EventEmitter2,
    ) {}

    @Get('callback')
    async callback(
        @Query('code') code: string | undefined,
        @Query('state') state: string | undefined,
        @Query('error') error: string | undefined,
        @Query('error_description') errorDescription: string | undefined,
        @Res() res: ServerResponse,
    ): Promise<void> {
        if (error) {
            const message = errorDescription ? `${error}: ${errorDescription}` : error;
            this.logger.warn(`OAuth callback rejected: ${message}`);
            sendHtml(res, 400, 'Authorization denied', message);
            return;
        }
        if (!code || !state) {
            sendHtml(res, 400, 'Missing code/state', 'Callback URL is missing `code` or `state` parameters.');
            return;
        }
        try {
            const result = await this.credentials.completeAuth(state, code);
            this.events.emit('integration.auth.completed', {
                userId: result.userId,
                provider: result.provider,
            } satisfies IntegrationAuthCompletedEvent);
            this.logger.log(`OAuth completed: user=${result.userId} provider=${result.provider}`);
            const providerLabel = this.credentials.getProviderLabel(result.provider);
            sendHtml(
                res,
                200,
                `${providerLabel} connected`,
                `You can close this tab and return to Slack. Your ${providerLabel} account is now linked for agent tasks.`,
            );
        } catch (error_) {
            const message = error_ instanceof Error ? error_.message : String(error_);
            this.logger.warn(`OAuth callback failed: ${message}`);
            sendHtml(res, 400, 'Authorization failed', message);
        }
    }
}

function sendHtml(res: ServerResponse, status: number, title: string, body: string): void {
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(renderHtml(title, body));
}

function renderHtml(title: string, body: string): string {
    const safeTitle = escapeHtml(title);
    const safeBody = escapeHtml(body);
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
    body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #0b0d12; color: #e8eaf0; }
    main { max-width: 32rem; padding: 2rem; text-align: center; }
    h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
    p { margin: 0; color: #9aa0ac; line-height: 1.5; }
</style>
</head>
<body>
<main>
    <h1>${safeTitle}</h1>
    <p>${safeBody}</p>
</main>
</body>
</html>`;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

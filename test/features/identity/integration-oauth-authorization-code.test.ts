import assert from 'node:assert/strict';
import type {ServerResponse} from 'node:http';
import {test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {
    AuthCallbackController,
    type IntegrationAuthCompletedEvent,
} from '../../../src/features/identity/auth/auth-callback.controller';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';

void test('AuthCallbackController completes callback and emits integration completion event', async () => {
    const credentials = createCredentials();
    const {controller, emitted} = createController(credentials);
    const res = new FakeServerResponse();

    await controller.callback('code-success', 'state-1', undefined, undefined, res.asServerResponse());

    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Jira connected/);
    assert.match(res.body, /Your Jira account is now linked for agent tasks\./);
    assert.deepEqual(credentials.calls, [{state: 'state-1', code: 'code-success'}]);
    assert.deepEqual(emitted, [{userId: 'U123', provider: 'jira'}]);
});

void test('AuthCallbackController rejects provider callback errors before completing auth', async () => {
    const credentials = createCredentials();
    const {controller, emitted} = createController(credentials);
    const res = new FakeServerResponse();

    await controller.callback(
        undefined,
        'state-1',
        'access_denied',
        'User denied <scope>',
        res.asServerResponse(),
    );

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authorization denied/);
    assert.match(res.body, /access_denied: User denied &lt;scope&gt;/);
    assert.equal(credentials.calls.length, 0);
    assert.equal(emitted.length, 0);
});

void test('AuthCallbackController rejects missing code or state before consuming credentials', async () => {
    const credentials = createCredentials();
    const {controller, emitted} = createController(credentials);
    const res = new FakeServerResponse();

    await controller.callback('code-1', undefined, undefined, undefined, res.asServerResponse());

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Missing code\/state/);
    assert.equal(credentials.calls.length, 0);
    assert.equal(emitted.length, 0);
});

void test('AuthCallbackController renders invalid state errors without completion event', async () => {
    const credentials = createCredentials({
        async completeAuth(): Promise<{userId: string; provider: IntegrationProvider}> {
            throw new Error('Unknown or expired OAuth state. Please start /connect again.');
        },
    });
    const {controller, emitted} = createController(credentials);
    const res = new FakeServerResponse();

    await controller.callback('code-1', 'expired-state', undefined, undefined, res.asServerResponse());

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authorization failed/);
    assert.match(res.body, /Unknown or expired OAuth state/);
    assert.deepEqual(credentials.calls, [{state: 'expired-state', code: 'code-1'}]);
    assert.equal(emitted.length, 0);
});

type FakeCredentials = Pick<IntegrationCredentialService, 'completeAuth' | 'getProviderLabel'> & {
    calls: Array<{state: string; code: string}>;
};

function createCredentials(
    overrides: Partial<Pick<IntegrationCredentialService, 'completeAuth'>> = {},
): FakeCredentials {
    const calls: Array<{state: string; code: string}> = [];
    return {
        calls,
        async completeAuth(state: string, code: string): Promise<{userId: string; provider: IntegrationProvider}> {
            calls.push({state, code});
            if (overrides.completeAuth) {
                return overrides.completeAuth(state, code);
            }
            return {userId: 'U123', provider: 'jira'};
        },
        getProviderLabel(provider: IntegrationProvider): string {
            if (provider === 'jira') return 'Jira';
            if (provider === 'gitlab') return 'GitLab';
            if (provider === 'google') return 'Google Calendar';
            if (provider === 'confluence') return 'Confluence';
            return provider;
        },
    };
}

function createController(credentials: FakeCredentials): {
    controller: AuthCallbackController;
    emitted: IntegrationAuthCompletedEvent[];
} {
    const events = new EventEmitter2();
    const emitted: IntegrationAuthCompletedEvent[] = [];
    events.on('integration.auth.completed', (event: IntegrationAuthCompletedEvent) => {
        emitted.push(event);
    });
    return {
        controller: new AuthCallbackController(
            credentials as unknown as IntegrationCredentialService,
            events,
        ),
        emitted,
    };
}

class FakeServerResponse {
    statusCode = 200;
    readonly headers = new Map<string, number | string | readonly string[]>();
    body = '';

    setHeader(name: string, value: number | string | readonly string[]): this {
        this.headers.set(name, value);
        return this;
    }

    end(chunk?: string | Uint8Array): this {
        if (typeof chunk === 'string') {
            this.body += chunk;
        } else if (chunk) {
            this.body += Buffer.from(chunk).toString('utf8');
        }
        return this;
    }

    asServerResponse(): ServerResponse {
        return this as unknown as ServerResponse;
    }
}

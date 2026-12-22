import 'reflect-metadata';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Test, type TestingModule} from '@nestjs/testing';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    isSproutWorkflowFailureError,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
} from '@sprout/sdk';
import type {
    DefinedSproutPackage,
    SproutHostCapabilityRequest,
    SproutMutationToolContext,
} from '@sprout/sdk';

const PACKAGE_ROOT = path.resolve(__dirname, '..');

const READ_TOOL_IDS = [
    'list_calendars',
    'list_events',
    'get_event',
    'search_events',
    'get_free_busy',
] as const;

const MUTATING_TOOLS = {
    create_event: 'normal',
    update_event: 'normal',
    delete_event: 'critical',
    rsvp_event: 'normal',
} as const;

void test('calendar Nest module collects the exact provider inventory', async () => {
    const loaded = await loadCalendarPackage();
    assert.equal(loaded.packageJson.name, '@sprout/calendar');
    assert.equal(loaded.packageJson.version, '2.0.0');
    assert.deepEqual(readSproutNestPackage(loaded.moduleClass)?.metadata, {
        apiVersion: 1,
        name: '@sprout/calendar',
        version: '2.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        agents: {directory: 'agents'},
    });
    assert.deepEqual(
        readSproutPackageModuleDescriptorProviders(loaded.moduleClass)
            .map(({name}) => name),
        [
            'GoogleIntegrationProvider',
            'CalendarToolGroup',
        ],
    );
    assert.equal(loaded.artifact.workflows, undefined);

    const definition = loaded.artifact.contribution;
    assert.deepEqual(definition.contracts, []);
    assert.deepEqual(definition.validators, []);
    assert.deepEqual(definition.webhooks, []);
    assert.deepEqual(definition.triggers, []);
    assert.deepEqual(definition.requiredHostCapabilities, ['integration.http']);
    assert.deepEqual(definition.integrations.map(({id}) => id), ['google']);
    assert.deepEqual(
        definition.tools.map(({id}) => id),
        [...READ_TOOL_IDS, ...Object.keys(MUTATING_TOOLS)],
    );
    for (const descriptor of definition.tools) {
        assert.deepEqual(descriptor.integrationIds, ['google'], descriptor.id);
    }
});

void test('google integration owns OAuth config, secrets, and strict connection schemas', async () => {
    const integration = (await loadDefinition()).integrations[0];
    assert.ok(integration);
    assert.deepEqual({
        id: integration.id,
        label: integration.label,
        order: integration.order,
        capabilities: integration.capabilities,
        credentialSchemaVersion: integration.credentialSchemaVersion,
        configSecretFields: integration.configSecretFields,
        credentialSecretFields: integration.credentialSecretFields,
    }, {
        id: 'google',
        label: 'Google Calendar',
        order: 40,
        capabilities: {oauth: true},
        credentialSchemaVersion: 1,
        configSecretFields: ['clientSecret'],
        credentialSecretFields: ['accessToken', 'refreshToken'],
    });

    const config = integration.config.parse({
        clientId: ' calendar-client ',
        clientSecret: ' calendar-secret ',
        scopes: [
            ' https://www.googleapis.com/auth/calendar ',
            'https://www.googleapis.com/auth/calendar.events',
        ],
        apiBaseUrl: ' https://www.googleapis.com ',
        httpTimeoutMs: 12_000,
    }) as Record<string, unknown>;
    assert.equal(config.clientId, 'calendar-client');
    assert.equal(config.clientSecret, 'calendar-secret');
    assert.deepEqual(config.scopes, [
        'https://www.googleapis.com/auth/calendar',
        'https://www.googleapis.com/auth/calendar.events',
    ]);
    assert.equal(
        config.apiBaseUrl,
        'https://www.googleapis.com',
    );
    assert.equal(config.httpTimeoutMs, 12_000);
    assert.equal(integration.config.safeParse({
        ...config,
        unknown: true,
    }).success, false);
    assert.equal(integration.config.safeParse({
        ...config,
        clientSecret: '   ',
    }).success, false);

    const credential = integration.credential.parse({
        authType: 'oauth',
        accessToken: ' access-token ',
        refreshToken: ' refresh-token ',
        expiresAt: '2026-07-29T12:00:00.000Z',
        accountId: ' user@example.com ',
        scopes: ' calendar ',
    }) as Record<string, unknown>;
    assert.equal(credential.accessToken, 'access-token');
    assert.equal(credential.refreshToken, 'refresh-token');
    assert.equal(credential.accountId, 'user@example.com');
    assert.equal(credential.scopes, 'calendar');
    assert.equal(integration.credential.safeParse({
        ...credential,
        accessToken: '',
    }).success, false);

    const getOAuthConfig = integration.connector.getOAuthConfig;
    assert.ok(getOAuthConfig);
    const oauth = await getOAuthConfig(
        'https://sprout.example.test/integrations/google/callback',
        {
            signal: new AbortController().signal,
            host: {
                invoke: async () => {
                    throw new Error('OAuth metadata must not invoke the host.');
                },
            },
            integration: {
                provider: 'google',
                config,
            },
        },
    );
    assert.deepEqual(oauth, {
        provider: 'google',
        clientId: 'calendar-client',
        clientSecret: 'calendar-secret',
        redirectUri: 'https://sprout.example.test/integrations/google/callback',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: [
            'https://www.googleapis.com/auth/calendar',
            'https://www.googleapis.com/auth/calendar.events',
            'openid',
            'email',
        ],
        tokenAuth: 'body',
        authorizationParams: {
            access_type: 'offline',
            prompt: 'consent',
        },
        accountInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo',
        accountIdField: 'email',
        useProxy: true,
    });
});

void test('calendar tools expose complete workflow-capable descriptors', async () => {
    const definition = await loadDefinition();

    for (const [toolId, approvalFloor] of Object.entries(MUTATING_TOOLS)) {
        const tool = definition.tools.find(({id}) => id === toolId);
        assert.ok(tool, toolId);
        assert.equal(tool.effect, 'mutation', toolId);
        assert.equal(tool.idempotent, true, toolId);
        assert.deepEqual(tool.surfaces, ['agent', 'workflow'], toolId);
        assert.equal(tool.approvalFloor, approvalFloor, toolId);
    }
    for (const toolId of READ_TOOL_IDS) {
        const tool = definition.tools.find(({id}) => id === toolId);
        assert.ok(tool, toolId);
        assert.equal(tool.effect, 'read', toolId);
        assert.equal(tool.idempotent, true, toolId);
        assert.deepEqual(tool.surfaces, ['agent', 'workflow'], toolId);
        assert.equal(tool.approvalFloor, undefined, toolId);
    }
});

void test('calendar schemas trim provider inputs and reject malformed requests', async () => {
    const definition = await loadDefinition();
    const getEvent = definition.tools.find(({id}) => id === 'get_event');
    const createEvent = definition.tools.find(({id}) => id === 'create_event');
    const updateEvent = definition.tools.find(({id}) => id === 'update_event');
    assert.ok(getEvent?.input);
    assert.ok(createEvent?.input);
    assert.ok(updateEvent?.input);

    assert.deepEqual(getEvent.input.parse({
        calendarId: ' team-calendar ',
        eventId: ' event-7 ',
    }), {
        calendarId: 'team-calendar',
        eventId: 'event-7',
    });
    assert.equal(getEvent.input.safeParse({
        calendarId: 'primary',
        eventId: '   ',
    }).success, false);
    assert.equal(getEvent.input.safeParse({
        calendarId: 'primary',
        eventId: 'event-7',
        unexpected: true,
    }).success, false);

    assert.deepEqual(createEvent.input.parse({
        summary: ' Planning ',
        startDateTime: ' 2026-07-30T10:00:00Z ',
        endDateTime: ' 2026-07-30T11:00:00Z ',
        attendees: [' first@example.com ', 'second@example.com'],
        calendarId: ' team ',
        timeZone: ' Asia/Yekaterinburg ',
    }), {
        summary: 'Planning',
        startDateTime: '2026-07-30T10:00:00Z',
        endDateTime: '2026-07-30T11:00:00Z',
        attendees: ['first@example.com', 'second@example.com'],
        calendarId: 'team',
        timeZone: 'Asia/Yekaterinburg',
    });
    assert.equal(createEvent.input.safeParse({
        summary: '',
        startDateTime: '2026-07-30T10:00:00Z',
        endDateTime: '2026-07-30T11:00:00Z',
    }).success, false);
    assert.equal(updateEvent.input.safeParse({
        eventId: 'event-7',
        calendarId: 'primary',
    }).success, false);
    assert.equal(updateEvent.input.safeParse({
        eventId: 'event-7',
        calendarId: 'primary',
        timeZone: 'Asia/Yekaterinburg',
    }).success, true);
    assert.deepEqual(updateEvent.input.parse({
        eventId: ' event-7 ',
        calendarId: ' primary ',
        summary: ' Updated planning ',
    }), {
        eventId: 'event-7',
        calendarId: 'primary',
        summary: 'Updated planning',
    });
});

void test('calendar mutating tools expose executable handlers directly', async () => {
    const definition = await loadDefinition();
    for (const toolId of Object.keys(MUTATING_TOOLS)) {
        const tool = definition.tools.find(({id}) => id === toolId);
        assert.ok(tool, toolId);
        assert.equal(typeof tool.handler, 'function', toolId);
    }
});

void test('calendar create tool uses a deterministic event ID and durable key', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'create_event');
    assert.ok(mutation?.input);
    const idempotencyKey = 'calendar-create-function-1';
    const expectedEventId = `sprout${await sha256Hex(idempotencyKey)}`;
    const calls: SproutHostCapabilityRequest[] = [];
    const googleEvent = {
        id: expectedEventId,
        summary: 'Planning',
        start: {dateTime: '2026-07-30T10:00:00Z'},
        end: {dateTime: '2026-07-30T11:00:00Z'},
        htmlLink: 'https://calendar.google.com/event?eid=created',
    };
    const context = handlerContext(async (request) => {
        calls.push(request);
        if (calls.length === 1) {
            return {status: 404, headers: {}, body: ''};
        }
        return {
            status: 200,
            headers: {'content-type': 'application/json'},
            body: JSON.stringify(googleEvent),
        };
    }, idempotencyKey);
    const request = mutation.input.parse({
        summary: ' Planning ',
        startDateTime: ' 2026-07-30T10:00:00Z ',
        endDateTime: ' 2026-07-30T11:00:00Z ',
        attendees: [' dev@example.com '],
        calendarId: ' team ',
    });

    assert.deepEqual(await mutation.handler(request, context), {
        ok: true,
        eventId: expectedEventId,
        htmlLink: 'https://calendar.google.com/event?eid=created',
    });

    assert.equal(calls.length, 2);
    const observationCall = httpInput(calls[0]);
    assert.deepEqual({
        method: observationCall.method,
        url: observationCall.url,
    }, {
        method: 'GET',
        url: `https://www.googleapis.com/calendar/v3/calendars/team/events/${expectedEventId}`,
    });
    const mutationCall = httpInput(calls[1]);
    assert.equal(mutationCall.method, 'POST');
    assert.equal(
        mutationCall.url,
        'https://www.googleapis.com/calendar/v3/calendars/team/events?sendUpdates=all',
    );
    assert.equal(mutationCall.idempotencyKey, idempotencyKey);
    assert.deepEqual(mutationCall.headers, {
        accept: 'application/json',
        authorization: 'Bearer access-token',
        'content-type': 'application/json',
    });
    const mutationBody = mutationCall.body;
    assert.ok(typeof mutationBody === 'string');
    assert.deepEqual(JSON.parse(mutationBody), {
        id: expectedEventId,
        summary: 'Planning',
        start: {dateTime: '2026-07-30T10:00:00Z'},
        end: {dateTime: '2026-07-30T11:00:00Z'},
        attendees: [{email: 'dev@example.com'}],
    });

    const replayCalls: SproutHostCapabilityRequest[] = [];
    assert.deepEqual(await mutation.handler(
        request,
        handlerContext(async (hostRequest) => {
            replayCalls.push(hostRequest);
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify(googleEvent),
            };
        }, idempotencyKey),
    ), {
        ok: true,
        eventId: expectedEventId,
        htmlLink: 'https://calendar.google.com/event?eid=created',
    });
    assert.equal(replayCalls.length, 1);
    assert.equal(httpInput(replayCalls[0]).method, 'GET');
});

void test('calendar update tool skips a mutation when the pre-read already matches', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'update_event');
    assert.ok(mutation?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const result = await mutation.handler(
        mutation.input.parse({
            eventId: 'event-7',
            calendarId: 'primary',
            summary: 'Updated planning',
        }),
        handlerContext(async (request) => {
            calls.push(request);
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({
                    id: 'event-7',
                    summary: 'Updated planning',
                    start: {dateTime: '2026-07-30T10:00:00Z'},
                    end: {dateTime: '2026-07-30T11:00:00Z'},
                }),
            };
        }, 'calendar-update-no-op-1'),
    );

    assert.deepEqual(result, {
        ok: true,
        message: 'Event event-7 updated.',
    });
    assert.equal(calls.length, 1);
    assert.equal(httpInput(calls[0]).method, 'GET');
});

void test('calendar update patches when only the timezone differs', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'update_event');
    assert.ok(mutation?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const result = await mutation.handler(
        mutation.input.parse({
            eventId: 'event-7',
            calendarId: 'primary',
            timeZone: 'Asia/Yekaterinburg',
        }),
        handlerContext(async (request) => {
            calls.push(request);
            if (calls.length === 1) {
                return {
                    status: 200,
                    headers: {'content-type': 'application/json'},
                    body: JSON.stringify({
                        id: 'event-7',
                        summary: 'Planning',
                        start: {
                            dateTime: '2026-07-30T10:00:00+05:00',
                            timeZone: 'Europe/Moscow',
                        },
                        end: {
                            dateTime: '2026-07-30T11:00:00+05:00',
                            timeZone: 'Europe/Moscow',
                        },
                    }),
                };
            }
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({id: 'event-7'}),
            };
        }, 'calendar-update-timezone-1'),
    );
    assert.deepEqual(result, {
        ok: true,
        message: 'Event event-7 updated.',
    });
    assert.equal(calls.length, 2);
    const patch = calls[1]?.input;
    assert.ok(patch && typeof patch === 'object');
    assert.equal((patch as {method?: unknown}).method, 'PATCH');
    assert.deepEqual(JSON.parse(String((patch as {body?: unknown}).body)), {
        start: {timeZone: 'Asia/Yekaterinburg'},
        end: {timeZone: 'Asia/Yekaterinburg'},
    });
});

void test('calendar known mutation preconditions become safe not-applied failures', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'update_event');
    assert.ok(mutation?.input);
    let calls = 0;
    await assert.rejects(
        async () => await mutation.handler(
            mutation.input.parse({
                eventId: 'missing-event',
                summary: 'Updated summary',
            }),
            handlerContext(async () => {
                calls += 1;
                return {status: 404, headers: {}, body: ''};
            }, 'calendar-update-missing-1'),
        ),
        (error: unknown) => {
            assert.equal(
                isSproutWorkflowFailureError(error),
                true,
                error instanceof Error
                    ? `${error.name}: ${error.message}`
                    : String(error),
            );
            if (!isSproutWorkflowFailureError(error)) return false;
            assert.deepEqual(error.workflowFailure, {
                kind: 'external_terminal',
                code: 'calendar.event_not_found',
                retryable: false,
                sideEffectState: 'none',
            });
            return true;
        },
    );
    assert.equal(calls, 1);
});

void test('calendar delete tool pre-reads before deleting an existing event', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'delete_event');
    assert.ok(mutation?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const context = handlerContext(async (request) => {
        calls.push(request);
        if (calls.length > 1) return {status: 204, headers: {}, body: ''};
        return {
            status: 200,
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
                id: 'event-7',
                summary: 'Still present',
                start: {dateTime: '2026-07-30T10:00:00Z'},
                end: {dateTime: '2026-07-30T11:00:00Z'},
            }),
        };
    }, 'calendar-delete-function-1');
    const result = await mutation.handler(mutation.input.parse({
        eventId: 'event-7',
        calendarId: 'primary',
    }), context);
    assert.deepEqual(result, {
        ok: true,
        message: 'Event event-7 deleted.',
    });
    assert.equal(calls.length, 2);
    assert.deepEqual({
        method: httpInput(calls[0]).method,
        url: httpInput(calls[0]).url,
    }, {
        method: 'GET',
        url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events/event-7',
    });
    const deletion = httpInput(calls[1]);
    assert.equal(deletion.method, 'DELETE');
    assert.equal(
        deletion.url,
        'https://www.googleapis.com/calendar/v3/calendars/primary/events/event-7?sendUpdates=all',
    );
    assert.equal(deletion.idempotencyKey, 'calendar-delete-function-1');
});

void test('calendar delete tool returns success without mutation when already absent', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'delete_event');
    assert.ok(mutation?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const context = handlerContext(async (request) => {
        calls.push(request);
        return {status: 404, headers: {}, body: ''};
    }, 'calendar-delete-no-op-1');
    assert.deepEqual(await mutation.handler(mutation.input.parse({
        eventId: 'already-absent',
        calendarId: 'primary',
    }), context), {
        ok: true,
        message: 'Event already-absent deleted.',
    });
    assert.equal(calls.length, 1);
});

void test('calendar read handler uses the bounded integration HTTP capability and maps events', async () => {
    const definition = await loadDefinition();
    const getEvent = definition.tools.find(({id}) => id === 'get_event');
    assert.ok(getEvent?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const output = await getEvent.handler(
        getEvent.input.parse({
            calendarId: ' team calendar ',
            eventId: 'event/7',
        }),
        handlerContext(async (request) => {
            calls.push(request);
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({
                    id: 'event/7',
                    summary: 'Planning',
                    description: 'Review the release.',
                    location: 'Room 7',
                    start: {dateTime: '2026-07-30T10:00:00Z'},
                    end: {dateTime: '2026-07-30T11:00:00Z'},
                    status: 'confirmed',
                    htmlLink: 'https://calendar.google.com/event?eid=7',
                    organizer: {email: 'lead@example.com'},
                    attendees: [
                        {email: 'dev@example.com', responseStatus: 'accepted'},
                    ],
                }),
            };
        }),
    );

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.capability, 'integration.http');
    assert.equal(call.operation, 'request');
    assert.ok(isRecord(call.input));
    assert.equal(
        call.input.url,
        'https://www.googleapis.com/calendar/v3/calendars/team%20calendar/events/event%2F7',
    );
    assert.equal(call.input.method, 'GET');
    assert.deepEqual(call.input.headers, {
        accept: 'application/json',
        authorization: 'Bearer access-token',
    });
    assert.equal(call.input.timeoutMs, 12_000);
    assert.equal('body' in call.input, false);
    assert.deepEqual(output, {
        id: 'event/7',
        summary: 'Planning',
        description: 'Review the release.',
        location: 'Room 7',
        start: '2026-07-30T10:00:00Z',
        end: '2026-07-30T11:00:00Z',
        status: 'confirmed',
        htmlLink: 'https://calendar.google.com/event?eid=7',
        organizer: 'lead@example.com',
        attendees: [{
            email: 'dev@example.com',
            responseStatus: 'accepted',
        }],
        isAllDay: false,
    });
});

void test('calendar list events preserves ordered single-event and all-day mapping', async () => {
    const listEvents = (await loadDefinition()).tools.find(
        ({id}) => id === 'list_events',
    );
    assert.ok(listEvents?.input);
    const calls: SproutHostCapabilityRequest[] = [];
    const output = await listEvents.handler(
        listEvents.input.parse({
            calendarId: ' team ',
            timeMin: ' 2026-06-10T00:00:00Z ',
            timeMax: ' 2026-06-12T00:00:00Z ',
            maxResults: 5,
            query: ' plan ',
        }),
        handlerContext(async (request) => {
            calls.push(request);
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({
                    items: [
                        {
                            id: 'event-1',
                            summary: 'Planning',
                            start: {dateTime: '2026-06-10T10:00:00Z'},
                            end: {dateTime: '2026-06-10T11:00:00Z'},
                        },
                        {
                            id: 'event-2',
                            summary: 'Holiday',
                            start: {date: '2026-06-11'},
                            end: {date: '2026-06-12'},
                        },
                    ],
                }),
            };
        }),
    );

    assert.equal(calls.length, 1);
    const request = httpInput(calls[0]);
    assert.equal(request.method, 'GET');
    assert.ok(typeof request.url === 'string');
    const url = new URL(request.url);
    assert.equal(
        url.pathname,
        '/calendar/v3/calendars/team/events',
    );
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        timeMin: '2026-06-10T00:00:00Z',
        timeMax: '2026-06-12T00:00:00Z',
        maxResults: '5',
        singleEvents: 'true',
        orderBy: 'startTime',
        q: 'plan',
    });
    assert.deepEqual(output, {
        events: [
            {
                id: 'event-1',
                summary: 'Planning',
                description: null,
                location: null,
                start: '2026-06-10T10:00:00Z',
                end: '2026-06-10T11:00:00Z',
                status: null,
                htmlLink: null,
                organizer: null,
                attendees: [],
                isAllDay: false,
            },
            {
                id: 'event-2',
                summary: 'Holiday',
                description: null,
                location: null,
                start: '2026-06-11',
                end: '2026-06-12',
                status: null,
                htmlLink: null,
                organizer: null,
                attendees: [],
                isAllDay: true,
            },
        ],
    });
});

void test('calendar RSVP tool patches only the current Google attendee', async () => {
    const mutation = (await loadDefinition()).tools.find(({id}) => id === 'rsvp_event');
    assert.ok(mutation?.input);
    const patchRequests: Record<string, unknown>[] = [];
    const context = handlerContext(async (request) => {
        const input = httpInput(request);
        assert.ok(typeof input.url === 'string');
        const url = new URL(input.url);
        if (input.method === 'GET' && url.pathname.endsWith('/calendarList')) {
            return {
                status: 200,
                headers: {'content-type': 'application/json'},
                body: JSON.stringify({
                    items: [{
                        id: 'me@example.com',
                        summary: 'Primary',
                        primary: true,
                    }],
                }),
            };
        }
        if (input.method === 'PATCH') {
            patchRequests.push(input);
        }
        return {
            status: 200,
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
                id: 'event-9',
                summary: 'Planning',
                start: {dateTime: '2026-07-30T10:00:00Z'},
                end: {dateTime: '2026-07-30T11:00:00Z'},
                attendees: [
                    {
                        email: 'me@example.com',
                        responseStatus: 'needsAction',
                    },
                    {
                        email: 'peer@example.com',
                        responseStatus: 'tentative',
                    },
                ],
            }),
        };
    }, 'calendar-rsvp-function-1');
    const request = mutation.input.parse({
        eventId: 'event-9',
        calendarId: 'primary',
        response: 'accepted',
    });
    assert.deepEqual(await mutation.handler(request, context), {
        ok: true,
        message: 'RSVP accepted for event event-9.',
    });
    assert.equal(patchRequests.length, 1);
    const patch = patchRequests[0];
    assert.ok(patch);
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.idempotencyKey, 'calendar-rsvp-function-1');
    assert.ok(typeof patch.body === 'string');
    assert.deepEqual(JSON.parse(patch.body), {
        attendees: [
            {
                email: 'me@example.com',
                responseStatus: 'accepted',
            },
            {
                email: 'peer@example.com',
                responseStatus: 'tentative',
            },
        ],
    });
});

void test('calendar read handlers fail closed without invocation state or valid host responses', async () => {
    const getEvent = (await loadDefinition()).tools.find(
        ({id}) => id === 'get_event',
    );
    assert.ok(getEvent?.input);
    const input = getEvent.input.parse({
        calendarId: 'primary',
        eventId: 'event-7',
    });
    const withoutIntegration = handlerContext(async () => ({
        status: 200,
        headers: {},
        body: '{}',
    }));
    delete (withoutIntegration as {integration?: unknown}).integration;
    await assert.rejects(
        async () => await getEvent.handler(input, withoutIntegration),
        /integration|google|context/iu,
    );
    await assert.rejects(
        async () => await getEvent.handler(
            input,
            handlerContext(async () => ({
                status: '200',
                headers: {},
                body: '{}',
            })),
        ),
        /host capability|integration\.http|status|response|number|expected/iu,
    );
});

void test('calendar package remains a self-contained Nest and SDK CommonJS boundary', () => {
    const packageJson = readCalendarPackageJson();
    const source = readFileSync(
        path.resolve(PACKAGE_ROOT, packageJson.main),
        'utf8',
    );
    const requiredModules = [...source.matchAll(
        /\brequire\(\s*(['"])([^'"]+)\1\s*\)/gu,
    )].map((match) => match[2]);
    assert.deepEqual(
        [...new Set(requiredModules)].sort(),
        [
            '@nestjs/common',
            '@sprout/sdk',
            '@sprout/sdk/package',
            'reflect-metadata',
        ],
    );

    for (const forbidden of [
        'typeorm',
        'src/',
        'StorageService',
        'IntegrationCredentialService',
        'AppConfig',
        'CipherService',
        'google-auth-library',
        'userContext',
    ]) {
        assert.equal(source.includes(forbidden), false, forbidden);
    }
});

void test('calendar keeps Google provider implementation outside contracts', () => {
    assert.equal(
        readFileSync(
            path.join(PACKAGE_ROOT, 'src/contracts/index.ts'),
            'utf8',
        ).trim(),
        [
            "export * from './event-models';",
            "export * from './google-api-contracts';",
            "export * from './google-integration-contracts';",
            "export * from './mutation-contracts';",
            "export * from './read-contracts';",
        ].join('\n'),
    );
    for (const providerFile of [
        'src/main.ts',
        'src/integrations/google/calendar-tool.group.ts',
        'src/integrations/google/google-calendar.client.ts',
        'src/integrations/google/google-calendar.module.ts',
        'src/integrations/google/google-calendar.service.ts',
        'src/integrations/google/google-integration.provider.ts',
    ]) {
        assert.equal(existsSync(path.join(PACKAGE_ROOT, providerFile)), true, providerFile);
    }
    const canonicalDecorators = {
        'src/integrations/google/calendar-tool.group.ts': '@Tool(',
        'src/integrations/google/google-integration.provider.ts':
            '@PackageIntegration(',
    } as const;
    for (const [providerFile, decorator] of Object.entries(canonicalDecorators)) {
        const source = readFileSync(path.join(PACKAGE_ROOT, providerFile), 'utf8');
        assert.equal(source.includes(decorator), true, providerFile);
        assert.equal(source.includes('@SproutDescriptorProvider'), false, providerFile);
        assert.equal(source.includes('@SproutActionDescriptor'), false, providerFile);
        assert.equal(source.includes('@SproutToolDescriptor'), false, providerFile);
        assert.equal(source.includes('@SproutIntegrationDescriptor'), false, providerFile);
    }
    for (const legacySource of [
        'main.ts',
        'contracts/index.ts',
        'integrations/google/google-calendar-client.ts',
    ]) {
        assert.equal(
            existsSync(path.join(PACKAGE_ROOT, legacySource)),
            false,
            legacySource,
        );
    }
    for (const contractFile of [
        'event-models.ts',
        'google-api-contracts.ts',
        'google-integration-contracts.ts',
        'mutation-contracts.ts',
        'read-contracts.ts',
    ]) {
        const source = readFileSync(
            path.join(PACKAGE_ROOT, 'src/contracts', contractFile),
            'utf8',
        );
        assert.equal(source.includes('@Injectable'), false, contractFile);
        assert.equal(source.includes('SproutDescriptor'), false, contractFile);
    }
});

let cachedDefinition: Promise<DefinedSproutPackage> | undefined;

function loadDefinition(): Promise<DefinedSproutPackage> {
    cachedDefinition ??= loadCalendarPackage().then(
        ({contribution}) => contribution,
    );
    return cachedDefinition;
}

type LoadedCalendarPackage = Readonly<{
    packageJson: Readonly<{name: string; version: string; main: string}>;
    modulePath: string;
    moduleClass: new (...args: never[]) => object;
    artifact: ReturnType<typeof collectSproutPackageModuleArtifactContribution>;
    contribution: DefinedSproutPackage;
    moduleRef: TestingModule;
}>;

let cachedCalendarPackage: Promise<LoadedCalendarPackage> | undefined;

function loadCalendarPackage(): Promise<LoadedCalendarPackage> {
    cachedCalendarPackage ??= createCalendarPackage();
    return cachedCalendarPackage;
}

async function createCalendarPackage(): Promise<LoadedCalendarPackage> {
    const packageJson = readCalendarPackageJson();
    const modulePath = path.resolve(PACKAGE_ROOT, packageJson.main);
    assert.equal(existsSync(modulePath), true, modulePath);
    delete require.cache[require.resolve(modulePath)];
    const runtimeExports = require(modulePath) as unknown;
    assert.ok(isRecord(runtimeExports));
    const moduleClass = runtimeExports.SproutPackageModule;
    assert.equal(typeof moduleClass, 'function');

    const typedModuleClass = moduleClass as new (...args: never[]) => object;
    const moduleRef = await Test.createTestingModule({
        imports: [typedModuleClass],
    }).compile();
    try {
        await moduleRef.init();
        const providerInstances = readSproutPackageModuleDescriptorProviders(
            typedModuleClass,
        ).map((providerClass) => moduleRef.get<object>(
            providerClass,
            {strict: false},
        ));
        return {
            packageJson: {
                name: packageJson.name,
                version: packageJson.version,
                main: packageJson.main,
            },
            modulePath,
            moduleClass: typedModuleClass,
            artifact: collectSproutPackageModuleArtifactContribution(
                typedModuleClass,
            ),
            contribution: collectSproutPackageModuleContribution(
                typedModuleClass,
                providerInstances,
            ).contribution,
            moduleRef,
        };
    } catch (error) {
        await moduleRef.close();
        throw error;
    }
}

after(async () => {
    const loaded = await cachedCalendarPackage?.catch(() => undefined);
    await loaded?.moduleRef.close();
});

function readCalendarPackageJson(): Readonly<{
    name: string;
    version: string;
    main: string;
}> {
    const packageJson = JSON.parse(
        readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as unknown;
    if (
        !isRecord(packageJson)
        || typeof packageJson.name !== 'string'
        || typeof packageJson.version !== 'string'
        || typeof packageJson.main !== 'string'
    ) {
        throw new TypeError('Calendar package.json transport metadata is invalid.');
    }
    return {
        name: packageJson.name,
        version: packageJson.version,
        main: packageJson.main,
    };
}

function handlerContext(
    invoke: (request: SproutHostCapabilityRequest) => Promise<unknown>,
    idempotencyKey = 'calendar-test-idempotency',
): SproutMutationToolContext {
    return {
        signal: new AbortController().signal,
        host: {invoke},
        origin: {
            kind: 'workflow',
            runId: '11111111-1111-4111-8111-111111111111',
            stepId: 'calendar-read',
            workflow: {
                name: 'calendar-read',
                catalogSnapshotId: '22222222-2222-4222-8222-222222222222',
                stepAttemptId: '1',
                runStartedAt: null,
            },
        },
        caller: {},
        integrations: new Map(),
        packageSnapshot: {
            name: '@sprout/calendar',
            version: '1.0.0',
            artifactDigest: 'calendar-test-artifact',
            configRevision: 'test',
        },
        action: {
            idempotencyKey,
            actionSetId: 'calendar-test-action-set',
            actionId: 'calendar-test-action',
            approvalLevel: 'normal',
        },
        package: {
            name: '@sprout/calendar',
            version: '1.0.0',
            configRevision: 'test',
        },
        integration: {
            provider: 'google',
            config: {
                clientId: 'calendar-client',
                clientSecret: 'calendar-secret',
                scopes: [
                    'https://www.googleapis.com/auth/calendar',
                    'https://www.googleapis.com/auth/calendar.events',
                ],
                apiBaseUrl: 'https://www.googleapis.com',
                httpTimeoutMs: 12_000,
            },
            credential: {
                authType: 'oauth',
                accessToken: 'access-token',
                refreshToken: 'refresh-token',
                expiresAt: '2026-07-29T12:00:00.000Z',
                accountId: 'user@example.com',
                scopes: 'calendar',
            },
            connection: {
                ref: 'google-main',
                packageName: '@sprout/calendar',
                packageVersion: '1.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'test',
            },
        },
    };
}

function httpInput(
    request: SproutHostCapabilityRequest | undefined,
): Record<string, unknown> {
    assert.ok(request);
    assert.equal(request.capability, 'integration.http');
    assert.equal(request.operation, 'request');
    assert.ok(isRecord(request.input));
    return request.input;
}

async function sha256Hex(value: string): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value),
    );
    return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

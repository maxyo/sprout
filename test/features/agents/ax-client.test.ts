import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AxCodexApiClient, normalizeOpenAiTools} from '../../../src/features/agents/llm/executors/api/codex.executor';
import {toAxRequest, toSanitizedApiError, type ApiFetch} from '../../../src/features/agents/llm/executors/api/ax-shared';
import {buildMcpToolInputSchema} from '../../../src/features/mcp/server/mcp-tool-input-schema';
import {GitLabSearchPullRequestsInputSchema} from '../../../packages/scm/src/integrations/gitlab/gitlab-api-contracts';

type FetchCall = {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
};

function makeFetch(responseBody: Record<string, unknown>): {fetch: ApiFetch; calls: FetchCall[]} {
    const calls: FetchCall[] = [];
    const fetch: ApiFetch = async (input, init) => {
        calls.push({
            url: String(input),
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(responseBody), {
            status: 200,
            headers: {'content-type': 'application/json'},
        });
    };
    return {fetch, calls};
}

void test('toAxRequest forwards response format and schema to Ax', () => {
    const responseSchema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };

    const request = toAxRequest({
        model: 'gpt-test',
        messages: [{role: 'user', content: 'hi'}],
        responseFormat: 'json_schema',
        responseSchema,
    });

    assert.deepEqual(request.responseFormat, {
        type: 'json_schema',
        schema: responseSchema,
    });
});

void test('normalizeOpenAiTools drops provider-native tools and only marks strict-compatible schemas', () => {
    type OpenAiTool = NonNullable<Parameters<typeof normalizeOpenAiTools>[0]>[number];
    const tools: OpenAiTool[] = [
        {
            type: 'function',
            name: 'echo',
            description: 'Echo input',
            parameters: {type: 'object'},
        } as unknown as OpenAiTool,
        {
            type: 'function',
            name: 'strict_echo',
            description: 'Echo required input',
            parameters: {
                type: 'object',
                properties: {
                    what: {type: 'string'},
                    note: {type: ['string', 'null']},
                },
                required: ['what', 'note'],
                additionalProperties: false,
            },
        } as unknown as OpenAiTool,
        {
            type: 'function',
            name: 'run_workflow',
            description: 'Run a workflow',
            parameters: {
                type: 'object',
                properties: {
                    name: {type: 'string'},
                    inputs: {type: 'object', additionalProperties: {}},
                    idempotencyKey: {type: 'string'},
                },
                required: ['name'],
                additionalProperties: false,
            },
            strict: true,
        } as unknown as OpenAiTool,
        {type: 'web_search'} as unknown as OpenAiTool,
        {type: 'web_search_preview'} as unknown as OpenAiTool,
        {type: 'image_generation'} as unknown as OpenAiTool,
        {type: 'image_gen'} as unknown as OpenAiTool,
    ];

    const normalized = normalizeOpenAiTools(tools) ?? [];
    const normalizedRecords = normalized as unknown as Array<Record<string, unknown>>;

    assert.deepEqual(normalizedRecords.map((tool) => tool.type), ['function', 'function', 'function']);
    assert.equal(normalizedRecords[0].strict, false);
    assert.deepEqual((normalizedRecords[0].parameters as Record<string, unknown>).properties, {});
    assert.equal(normalizedRecords[1].strict, true);
    assert.equal(normalizedRecords[2].strict, false);
});

void test('AxCodexApiClient: GitLab MR branch filters stay optional on the wire', async () => {
    const parameters = buildMcpToolInputSchema({
        name: 'search_pull_requests',
        description: 'Search GitLab merge requests with filters.',
        parameters: GitLabSearchPullRequestsInputSchema,
        handler: async () => ({pullRequests: []}),
    }, undefined);
    const inputs = [
        {repository: 'group/repository'},
        {repository: 'group/repository', sourceBranch: 'feature/search'},
        {repository: 'group/repository', baseBranch: 'main'},
    ];
    for (const input of inputs) {
        const {fetch, calls} = makeFetch({
            id: 'resp_search', object: 'response', created_at: 1, status: 'completed',
            model: 'gpt-test',
            output: [{
                id: 'fc_search', type: 'function_call', status: 'completed',
                call_id: 'call_search', name: 'search_pull_requests',
                arguments: JSON.stringify(input),
            }],
            usage: {input_tokens: 1, output_tokens: 1},
        });
        const client = new AxCodexApiClient({
            apiKey: 'test-token',
            apiURL: 'https://openai.example/v1',
            model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined, fetch,
        });
        const result = await client.chat({
            model: 'gpt-test',
            messages: [{role: 'user', content: 'List merge requests for group/repository.'}],
            functions: [{
                name: 'search_pull_requests',
                description: 'Search GitLab merge requests with filters.',
                parameters,
            }],
        }, {signal: new AbortController().signal});

        const tools = calls[0].body.tools as Array<Record<string, unknown>>;
        assert.equal(tools[0].name, 'search_pull_requests');
        assert.equal(tools[0].strict, false);
        assert.deepEqual(tools[0].parameters, parameters);
        assert.deepEqual((tools[0].parameters as Record<string, unknown>).required, ['repository']);
        assert.deepEqual(result.functionCalls, [{
            id: 'call_search', name: 'search_pull_requests', args: input,
        }]);
        assert.deepEqual(GitLabSearchPullRequestsInputSchema.parse(result.functionCalls[0].args), input);
    }
});

void test('AxCodexApiClient: sends Responses request with base URL, schema, tools and previous_response_id', async () => {
    const {fetch, calls} = makeFetch({
        id: 'resp_1',
        object: 'response',
        created_at: 1,
        status: 'completed',
        model: 'gpt-test',
        output: [{
            id: 'fc_1',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_1',
            name: 'echo',
            arguments: JSON.stringify({what: 'hi'}),
        }],
        usage: {input_tokens: 4, output_tokens: 2, input_tokens_details: {cached_tokens: 1}},
    });
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
    });

    const result = await client.chat(
        {
            model: 'gpt-test',
            messages: [{role: 'user', content: 'hi'}],
            functions: [{
                name: 'echo',
                description: 'Echo input',
                parameters: {
                    type: 'object',
                    properties: {what: {type: 'string', description: 'What to echo'}},
                    required: ['what'],
                    additionalProperties: false,
                },
            }],
            responseSchema: {type: 'object', properties: {success: {type: 'boolean'}}},
            previousResponseId: 'resp_prev',
            promptCacheKey: 'stable-prompt-key',
            reasoningEffort: 'xhigh',
            maxOutputTokens: 256,
        },
        {signal: new AbortController().signal},
    );

    assert.equal(calls[0].url, 'https://api.openai.example/v1/responses');
    assert.equal(calls[0].headers.authorization, 'Bearer test-token');
    assert.equal(calls[0].body.previous_response_id, 'resp_prev');
    assert.equal(calls[0].body.prompt_cache_key, 'stable-prompt-key');
    assert.deepEqual(calls[0].body.reasoning, {effort: 'xhigh'});
    assert.equal(calls[0].body.max_output_tokens, 256);
    const tools = calls[0].body.tools as Array<Record<string, unknown>>;
    assert.equal(tools[0].strict, true);
    const text = calls[0].body.text as Record<string, unknown>;
    const format = text.format as Record<string, unknown>;
    assert.equal(format.type, 'json_schema');
    assert.equal(format.name, 'response');
    assert.deepEqual(format.schema, {type: 'object', properties: {success: {type: 'boolean'}}});
    assert.equal(format.strict, true);
    assert.equal(format.json_schema, undefined);
    assert.deepEqual(result.functionCalls, [{id: 'call_1', name: 'echo', args: {what: 'hi'}}]);
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 4, cachedInputTokens: 1, outputTokens: 2, totalTokens: 6,
        cachedInputStatus: 'actual', cachedInputSource: 'input_tokens_details.cached_tokens',
        rawUsage: {input_tokens: 4, output_tokens: 2, input_tokens_details: {cached_tokens: 1}},
    });
});

void test('AxCodexApiClient: the cache key follows each request in the body only', async () => {
    const {fetch, calls} = makeFetch({
        id: 'resp_1', object: 'response', created_at: 1, status: 'completed',
        model: 'gpt-test', output: [], usage: {input_tokens: 1, output_tokens: 1},
    });
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://openai.example/v1',
        model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined, fetch,
    });
    const keys = ['first-cache-key', 'first-cache-key', 'changed-cache-key', undefined];
    for (const [index, promptCacheKey] of keys.entries()) {
        await client.chat({
            model: 'gpt-test', messages: [{role: 'user', content: `Message ${index}`}],
            ...(promptCacheKey === undefined ? {} : {promptCacheKey}),
        }, {signal: new AbortController().signal});
    }
    assert.equal(calls.length, keys.length);
    for (const [index, call] of calls.entries()) {
        assert.equal(call.body.prompt_cache_key, keys[index]);
        assert.equal(JSON.stringify(call.headers).includes('cache-key'), false);
    }
});

void test('AxCodexApiClient: sends sampling parameters only when they are configured', async () => {
    const {fetch, calls} = makeFetch({
        id: 'resp_1', object: 'response', created_at: 1, status: 'completed',
        model: 'gpt-test', output: [], usage: {input_tokens: 1, output_tokens: 1},
    });
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://openai.example/v1',
        model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined, fetch,
    });
    const request = {
        model: 'gpt-test',
        messages: [{role: 'user' as const, content: 'hi'}],
        reasoningEffort: 'medium',
    };
    const {signal} = new AbortController();
    await client.chat(request, {signal});
    await client.chat({...request, temperature: 0.2, topP: 0.8}, {signal});

    assert.equal('temperature' in calls[0].body, false);
    assert.equal('top_p' in calls[0].body, false);
    assert.equal(calls[1].body.temperature, 0.2);
    assert.equal(calls[1].body.top_p, 0.8);
});

void test('AxCodexApiClient: keeps the request-level json schema format and leaves storage to the provider default', async () => {
    const responseSchema = {
        type: 'object',
        properties: {summary: {type: 'string'}},
        required: ['summary'],
        additionalProperties: false,
    };
    const {fetch, calls} = makeFetch({
        id: 'resp_1',
        object: 'response',
        created_at: 1,
        status: 'completed',
        model: 'gpt-test',
        output: [],
        usage: {input_tokens: 1, output_tokens: 1},
    });
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
        streamResponses: true,
    });

    await client.chat(
        {
            model: 'gpt-test',
            messages: [{role: 'user', content: 'hi'}],
            instructions: 'Return direct JSON.',
            responseFormat: 'json_schema',
            responseSchema,
        },
        {signal: new AbortController().signal},
    );

    const text = calls[0].body.text as Record<string, unknown>;
    const format = text.format as Record<string, unknown>;
    assert.deepEqual(format, {
        type: 'json_schema',
        name: 'response',
        schema: responseSchema,
        strict: true,
    });
    assert.equal('store' in calls[0].body, false);
    assert.equal(calls[0].body.previous_response_id, undefined);
});

void test('AxCodexApiClient: streaming SSE is folded into a normal response', async () => {
    const calls: FetchCall[] = [];
    const fetch: ApiFetch = async (input, init) => {
        calls.push({
            url: String(input),
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
            toSse([
                {
                    type: 'response.created',
                    sequence_number: 0,
                    response: responseMetadata('resp_stream'),
                },
                {
                    type: 'response.output_text.delta',
                    sequence_number: 1,
                    item_id: 'msg_1',
                    output_index: 0,
                    content_index: 0,
                    delta: '{"success":true,',
                },
                {
                    type: 'response.output_text.delta',
                    sequence_number: 2,
                    item_id: 'msg_1',
                    output_index: 0,
                    content_index: 0,
                    delta: '"result":"ok"}',
                },
                {
                    type: 'response.output_item.done',
                    sequence_number: 3,
                    output_index: 0,
                    item: {
                        id: 'msg_1',
                        type: 'message',
                        status: 'completed',
                        role: 'assistant',
                        content: [],
                    },
                },
                {
                    type: 'response.completed',
                    sequence_number: 4,
                    response: {
                        ...responseMetadata('resp_stream'),
                        usage: {
                            input_tokens: 4,
                            output_tokens: 2,
                            total_tokens: 6,
                            input_tokens_details: {cached_tokens: 3},
                        },
                    },
                },
            ]),
            {status: 200},
        );
    };
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
        streamResponses: true,
    });

    const result = await client.chat(
        {
            model: 'gpt-test',
            messages: [{role: 'user', content: 'hi'}],
            responseSchema: {type: 'object', properties: {success: {type: 'boolean'}}},
        },
        {signal: new AbortController().signal},
    );

    assert.equal(calls[0].body.stream, true);
    assert.equal(result.remoteId, 'resp_stream');
    assert.equal(result.text, '{"success":true,"result":"ok"}');
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 4, cachedInputTokens: 3, outputTokens: 2, totalTokens: 6,
        cachedInputStatus: 'actual', cachedInputSource: 'input_tokens_details.cached_tokens',
        rawUsage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: {cached_tokens: 3},
        },
    });
});

void test('AxCodexApiClient: streaming tool calls preserve call_id and do not append final arguments to deltas', async () => {
    const fetch: ApiFetch = async () => new Response(
        toSse([
            {
                type: 'response.created',
                sequence_number: 0,
                response: responseMetadata('resp_tool'),
            },
            {
                type: 'response.output_item.added',
                sequence_number: 1,
                output_index: 0,
                item: {
                    id: 'fc_1',
                    type: 'function_call',
                    status: 'in_progress',
                    call_id: 'call_1',
                    name: 'echo',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                sequence_number: 2,
                item_id: 'fc_1',
                output_index: 0,
                delta: '{"what":"hi"}',
            },
            {
                type: 'response.function_call_arguments.done',
                sequence_number: 3,
                item_id: 'fc_1',
                output_index: 0,
                arguments: '{"what":"hi"}',
            },
            {
                type: 'response.output_item.done',
                sequence_number: 4,
                output_index: 0,
                item: {
                    id: 'fc_1',
                    type: 'function_call',
                    status: 'completed',
                    call_id: 'call_1',
                    name: 'echo',
                    arguments: '{"what":"hi"}',
                },
            },
            {
                type: 'response.completed',
                sequence_number: 5,
                response: {
                    ...responseMetadata('resp_tool'),
                    output: [{
                        id: 'fc_1',
                        type: 'function_call',
                        status: 'completed',
                        call_id: 'call_1',
                        name: 'echo',
                        arguments: '{"what":"hi"}',
                    }],
                    usage: {prompt_tokens: 4, output_tokens: 2, total_tokens: 6},
                },
            },
        ]),
        {status: 200, headers: {'content-type': 'text/event-stream'}},
    );
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
        streamResponses: true,
    });

    const result = await client.chat(
        {
            model: 'gpt-test',
            messages: [{role: 'user', content: 'hi'}],
            functions: [{
                name: 'echo',
                description: 'Echo input',
                parameters: {type: 'object', properties: {what: {type: 'string'}}},
            }],
        },
        {signal: new AbortController().signal},
    );

    assert.deepEqual(result.functionCalls, [{id: 'call_1', name: 'echo', args: {what: 'hi'}}]);
});

void test('AxCodexApiClient: HTTP errors expose provider response without logging request body', async () => {
    const fetch: ApiFetch = async () => new Response(
        JSON.stringify({
            error: {
                message: 'Unsupported parameter: text.format',
                code: 'invalid_request_error',
            },
        }),
        {
            status: 400,
            statusText: 'Bad Request',
            headers: {'content-type': 'application/json'},
        },
    );
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
    });

    await assert.rejects(
        async () => {
            await client.chat(
                {
                    model: 'gpt-test',
                    messages: [{role: 'user', content: 'secret prompt should not be logged'}],
                    responseSchema: {type: 'object', properties: {success: {type: 'boolean'}}},
                },
                {signal: new AbortController().signal},
            );
        },
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /HTTP 400 - Bad Request/);
            assert.match(error.message, /Unsupported parameter: text\.format/);
            assert.match(error.stack ?? '', /Provider Response Body/);
            assert.match(error.stack ?? '', /invalid_request_error/);
            assert.doesNotMatch(error.stack ?? '', /Request Body/);
            assert.doesNotMatch(error.stack ?? '', /secret prompt should not be logged/);
            return true;
        },
    );
});

void test('AxCodexApiClient: delegates transient retries to Sprout and dispatches one HTTP request', async () => {
    let fetchCount = 0;
    const fetch: ApiFetch = async () => {
        fetchCount += 1;
        return new Response(
            JSON.stringify({error: {message: 'temporarily unavailable'}}),
            {
                status: 503,
                statusText: 'Service Unavailable',
                headers: {'content-type': 'application/json'},
            },
        );
    };
    const client = new AxCodexApiClient({
        apiKey: 'test-token',
        apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test',
        timeoutMs: 1000,
        proxyDispatcher: undefined,
        fetch,
    });

    await assert.rejects(
        client.chat(
            {
                model: 'gpt-test',
                messages: [{role: 'user', content: 'hi'}],
            },
            {signal: new AbortController().signal},
        ),
        /HTTP 503 - Service Unavailable/u,
    );
    assert.equal(fetchCount, 1);
});

for (const event of [
    {type: 'error', code: 'invalid_request_error', message: 'Invalid tool schema'},
    {type: 'error', error: {code: 'invalid_request_error', message: 'Invalid tool schema'}},
    {type: 'response.failed', response: {...responseMetadata('resp_failed'), status: 'failed', error: {code: 'invalid_request_error', message: 'Invalid tool schema'}}},
]) {
    void test(`AxCodexApiClient: rejects streamed provider failure ${JSON.stringify(event)}`, async () => {
        let calls = 0;
        const client = new AxCodexApiClient({
            apiKey: 'test-token', apiURL: 'https://api.openai.example/v1',
            model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined,
            streamResponses: true,
            fetch: async () => {
                calls += 1;
                return new Response(toSse([event]), {status: 200, headers: {'content-type': 'text/event-stream'}});
            },
        });
        await assert.rejects(client.chat({model: 'gpt-test', messages: [{role: 'user', content: 'hi'}]},
            {signal: new AbortController().signal}), /Codex provider response failed \(invalid_request_error\): Invalid tool schema/u);
        assert.equal(calls, 1);
    });
}

void test('toSanitizedApiError handles missing provider response body', () => {
    const error = toSanitizedApiError({
        name: 'AxAIServiceError',
        message: 'HTTP 500 - Internal Server Error',
        url: 'https://api.openai.example/v1/responses',
        status: 500,
        statusText: 'Internal Server Error',
        responseBody: undefined,
    });

    assert.match(error.stack ?? '', /Provider Response Body: undefined/);
});

function toSse(events: readonly Record<string, unknown>[]): string {
    return `${events
        .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
        .join('')}data: [DONE]\n\n`;
}

function responseMetadata(id: string): Record<string, unknown> {
    return {
        id,
        object: 'response',
        created: 1,
        model: 'gpt-test',
        output: [],
        usage: null,
    };
}

void test('AxCodexApiClient: JSON mode puts an instruction in the final HTTP input', async () => {
    const {fetch, calls} = makeFetch({id: 'resp_json', object: 'response', created_at: 1,
        status: 'completed', model: 'gpt-test', output: [], usage: {input_tokens: 1, output_tokens: 1}});
    const client = new AxCodexApiClient({apiKey: 'test-token', apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined, fetch});
    await client.chat({model: 'gpt-test', responseFormat: 'json_object',
        instructions: 'Return JSON.', messages: [{role: 'user', content: 'Продолжи ответ.'}]},
    {signal: new AbortController().signal});
    assert.deepEqual(calls[0].body.text, {format: {type: 'json_object'}});
    assert.match(JSON.stringify(calls[0].body.input), /json/iu);
    assert.match(JSON.stringify(calls[0].body.input), /Продолжи ответ/u);
});

void test('AxCodexApiClient: JSON wire hint preserves tool results and previous response', async () => {
    const {fetch, calls} = makeFetch({id: 'resp_json', object: 'response', created_at: 1,
        status: 'completed', model: 'gpt-test', output: [], usage: {input_tokens: 1, output_tokens: 1}});
    const client = new AxCodexApiClient({apiKey: 'test-token', apiURL: 'https://api.openai.example/v1',
        model: 'gpt-test', timeoutMs: 1000, proxyDispatcher: undefined, fetch});
    await client.chat({model: 'gpt-test', responseFormat: 'json_object', previousResponseId: 'resp_before',
        messages: [{role: 'function', functionId: 'call_lookup', result: 'lookup result'}]},
    {signal: new AbortController().signal});
    assert.equal(calls[0].body.previous_response_id, 'resp_before');
    const input = calls[0].body.input as Array<Record<string, unknown>>;
    assert.ok(input.some((item) => item.type === 'function_call_output'
        && item.call_id === 'call_lookup' && item.output === 'lookup result'));
    assert.match(JSON.stringify(input.at(-1)), /json/iu);
});

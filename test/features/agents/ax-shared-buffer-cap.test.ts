import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAxFetch} from '../../../src/features/agents/llm/executors/api/ax-shared';

function sseResponseFromChunks(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {'content-type': 'text/event-stream'},
  });
}

void test('createAxFetch bounds the SSE accumulator and still parses the trailing frame', async () => {
  const captured: unknown[] = [];
  const noiseFrame = `data: ${'x'.repeat(64 * 1024)}`;
  const chunks: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    chunks.push(noiseFrame);
  }
  chunks.push('\n\ndata: {"value":"final"}\n\n');

  const fetchImpl = createAxFetch({
    fetch: async (): Promise<Response> => sseResponseFromChunks(chunks),
    proxyDispatcher: undefined,
    onJsonResponse: (payload) => {
      captured.push(payload);
    },
  });

  const response = await fetchImpl('https://api.example.com/v1/responses', {method: 'POST'});
  assert.equal(response.status, 200);
  await response.text();

  assert.deepEqual(captured.at(-1), {value: 'final'});
});

void test('createAxFetch parses SSE frames without a content-type header when explicitly enabled', async () => {
  const captured: unknown[] = [];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"value":"missing-header"}\n\n'));
      controller.close();
    },
  });

  const fetchImpl = createAxFetch({
    fetch: async (): Promise<Response> => new Response(stream, {status: 200}),
    proxyDispatcher: undefined,
    assumeSseJsonResponse: true,
    onJsonResponse: (payload) => {
      captured.push(payload);
    },
  });

  const response = await fetchImpl('https://api.example.com/v1/responses', {method: 'POST'});
  assert.equal(response.status, 200);
  await response.text();

  assert.deepEqual(captured, [{value: 'missing-header'}]);
});

void test('createAxFetch truncates oversized error bodies for logging', async () => {
  const captured: unknown[] = [];
  const hugeBody = 'a'.repeat(256 * 1024);
  const fetchImpl = createAxFetch({
    fetch: async (): Promise<Response> =>
      new Response(hugeBody, {
        status: 500,
        headers: {'content-type': 'text/plain'},
      }),
    proxyDispatcher: undefined,
    onJsonResponse: (payload) => {
      captured.push(payload);
    },
  });

  const response = await fetchImpl('https://api.example.com/v1/responses', {method: 'POST'});
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.ok(text.length < hugeBody.length);
  assert.match(text, /chars truncated/);
});

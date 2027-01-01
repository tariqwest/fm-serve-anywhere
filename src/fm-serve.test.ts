import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FmServeError, fmServeChatCompletion, parseChatCompletionSse } from './fm-serve.js';
import { respond } from './respond.js';
import type { RespondResult } from './types.js';

const OVERFLOW = "The session's transcript exceeded the model's context size.";
const messages = [{ role: 'user' as const, content: 'ping' }];

const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const delta = (content: string) => frame({ choices: [{ index: 0, delta: { content } }] });
const finish = (reason: string) => frame({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const DONE = 'data: [DONE]\n\n';

/**
 * Recorded from `fm serve` on macOS 27.4 (26D5036l) when a `system` reply filled the 4,096-token
 * window. Only the first and the last three events are kept. No `[DONE]` follows the error.
 */
const RECORDED_OVERFLOW = [
  String.raw`data: {"created":1798660314,"model":"system","choices":[{"index":0,"delta":{"role":"assistant"}}],"object":"chat.completion.chunk","id":"chatcmpl-221B95CC-9AA8-4ED2-92FD-942D483B044C"}`,
  '',
  String.raw`data: {"created":1798660320,"model":"system","choices":[{"index":0,"delta":{"content":" treacherous waters that lay beyond.\n\nEvery morning,"}}],"object":"chat.completion.chunk","id":"chatcmpl-221B95CC-9AA8-4ED2-92FD-942D483B044C"}`,
  '',
  String.raw`data: {"created":1798660320,"model":"system","choices":[{"index":0,"delta":{"content":" Thomas climbed the spiral staircase, his footsteps echoing like"}}],"object":"chat.completion.chunk","id":"chatcmpl-221B95CC-9AA8-4ED2-92FD-942D483B044C"}`,
  '',
  String.raw`event: error`,
  String.raw`data: {"error":{"type":"server_error","code":"500","message":"The session's transcript exceeded the model's context size."}}`,
  '',
  '',
].join('\n');

type Reply = (res: http.ServerResponse, body: Record<string, unknown>) => void;

let dir: string;
let socketPath: string;
let server: http.Server;
let reply: Reply;
let bodies: Array<Record<string, unknown>>;

/** Send an SSE reply, one write per part so the client sees separate chunks. */
function sse(parts: string[], end: (res: http.ServerResponse) => void = (res) => res.end()): Reply {
  return (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const next = (index: number) => {
      const part = parts[index];
      if (part === undefined) end(res);
      else res.write(part, () => setTimeout(next, 5, index + 1));
    };
    next(0);
  };
}

function json(payload: unknown, status = 200): Reply {
  return (res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}

async function collect(stream: AsyncIterable<RespondResult>) {
  const chunks: RespondResult[] = [];
  let error: unknown;
  try {
    for await (const chunk of stream) chunks.push(chunk);
  } catch (caught) {
    error = caught;
  }
  return { chunks, error, text: chunks.map((chunk) => chunk.text).join('') };
}

const savedEnv = { ...process.env };

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'fmsa-'));
  socketPath = path.join(dir, 's');
  bodies = [];
  server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.end(JSON.stringify({ status: 'ok', models: [{ name: 'system', available: true }] }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      reply(res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.FM_SERVE_ANYWHERE_SERVE_SOCK = socketPath;
  process.env.FM_SERVE_ANYWHERE_AUTO_SERVE = '0';
});

afterEach(async () => {
  process.env = { ...savedEnv };
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe('parseChatCompletionSse', () => {
  it('concatenates delta content', () => {
    expect(parseChatCompletionSse(`${delta('Hel')}${delta('lo')}${DONE}`)).toEqual({
      text: 'Hello',
      done: true,
    });
  });

  it('ignores malformed chunks', () => {
    expect(parseChatCompletionSse(`data: not-json\n\n${delta('x')}`).text).toBe('x');
  });

  it('does not treat a null error as a failure', () => {
    const raw = frame({ error: null, choices: [{ delta: { content: 'x' } }] });
    expect(parseChatCompletionSse(raw)).toEqual({ text: 'x', done: false });
  });
});

describe('streamed errors', () => {
  const payload = { error: { message: OVERFLOW, type: 'server_error', code: '500' } };

  it.each([
    ['an error frame', [frame(payload)]],
    ['an error frame followed by [DONE]', [frame(payload), DONE]],
    ['a named error event', [`event: error\n${frame(payload)}`]],
  ])('delivers the partial text, then rejects on %s', async (_name, tail) => {
    reply = sse([delta('Partial '), delta('answer'), ...tail]);

    const { text, error } = await collect(respond('ping', { model: 'system', stream: true }));

    expect(text).toBe('Partial answer');
    expect(error).toBeInstanceOf(FmServeError);
    expect(error).toMatchObject({
      name: 'FmServeError',
      message: OVERFLOW,
      status: 500,
      code: '500',
      type: 'server_error',
      partialText: 'Partial answer',
    });
  });

  it('reports an error that is the first frame, instead of an empty stream', async () => {
    reply = sse([frame({ error: { message: OVERFLOW, code: 'context_length_exceeded' } })]);

    const { chunks, error } = await collect(respond('ping', { model: 'system', stream: true }));

    expect(chunks).toEqual([]);
    expect(error).toMatchObject({
      message: OVERFLOW,
      status: undefined,
      code: 'context_length_exceeded',
      partialText: '',
    });
  });

  it('keeps an error that shares a write with text or is split across writes', async () => {
    const raw = frame(payload);
    reply = sse([`${delta('Partial')}${raw.slice(0, 20)}`, raw.slice(20)]);

    const { text, error } = await collect(respond('ping', { model: 'system', stream: true }));

    expect(text).toBe('Partial');
    expect(error).toMatchObject({ message: OVERFLOW, partialText: 'Partial' });
  });

  it.each([
    ['a string error', frame({ error: OVERFLOW })],
    ['a named event with a bare payload', `event: error\n${frame({ message: OVERFLOW })}`],
    ['a named event with plain text', `event: error\ndata: ${OVERFLOW}\n\n`],
  ])('reads the message from %s', async (_name, raw) => {
    reply = sse([delta('Partial'), raw]);

    const { error } = await collect(respond('ping', { model: 'system', stream: true }));

    expect(error).toMatchObject({ message: OVERFLOW, partialText: 'Partial' });
  });

  it('rejects on the overflow frame recorded from a live system stream', async () => {
    reply = sse(RECORDED_OVERFLOW.split(/(?<=\n\n)/));

    const { text, error } = await collect(respond('ping', { model: 'system', stream: true }));

    const partialText =
      ' treacherous waters that lay beyond.\n\nEvery morning, Thomas climbed the spiral staircase, his footsteps echoing like';
    expect(text).toBe(partialText);
    expect(error).toBeInstanceOf(FmServeError);
    expect(error).toMatchObject({
      message: OVERFLOW,
      status: 500,
      code: '500',
      type: 'server_error',
      partialText,
    });
  });
});

describe('HTTP errors', () => {
  it.each([false, true])('carries status, code and type (stream: %s)', async (stream) => {
    reply = json({ error: { message: 'Unknown model', type: 'invalid_request_error', code: '400' } }, 400);

    const request = stream
      ? collect(respond('ping', { stream: true })).then(({ error }) => Promise.reject(error))
      : respond('ping');

    await expect(request).rejects.toMatchObject({
      name: 'FmServeError',
      message: 'Unknown model',
      status: 400,
      code: '400',
      type: 'invalid_request_error',
      partialText: '',
    });
  });

  it('falls back to the body, then to the status', async () => {
    reply = (res) => res.writeHead(503).end('starting up');
    await expect(respond('ping')).rejects.toMatchObject({ message: 'starting up', status: 503 });

    reply = (res) => res.writeHead(502).end();
    await expect(respond('ping')).rejects.toMatchObject({ message: 'fm serve HTTP 502', status: 502 });
  });
});

describe('dropped connections', () => {
  const drop = (res: http.ServerResponse) => res.destroy();
  const closed = { name: 'FmServeError', code: 'connection_closed' };

  it('delivers the partial text, then rejects when a stream is cut off', async () => {
    reply = sse([delta('Partial '), delta('answer')], drop);

    const { text, error } = await collect(respond('ping', { model: 'system', stream: true }));

    expect(text).toBe('Partial answer');
    expect(error).toMatchObject({ ...closed, partialText: 'Partial answer' });
  });

  it('rejects when a buffered reply is cut off', async () => {
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 500 });
      res.write('{"choices":[', () => setTimeout(() => res.destroy(), 5));
    };

    await expect(respond('ping')).rejects.toMatchObject({ ...closed, partialText: '' });
  });

  it('prefers an error frame that arrived just before the cut', async () => {
    reply = sse([delta('Partial'), `data: ${JSON.stringify({ error: { message: OVERFLOW } })}`], drop);

    const { error } = await collect(respond('ping', { stream: true }));

    expect(error).toMatchObject({ message: OVERFLOW, partialText: 'Partial' });
  });

  it('accepts a stream that is cut off after it already finished', async () => {
    reply = sse([delta('Whole answer'), finish('stop'), DONE], drop);

    await expect(collect(respond('ping', { stream: true }))).resolves.toMatchObject({
      text: 'Whole answer',
      error: undefined,
    });
  });
});

describe('abort', () => {
  it('rejects a stream with "cancelled" after partial text', async () => {
    const controller = new AbortController();
    reply = sse([delta('Partial')], () => {});
    const received: string[] = [];

    const run = (async () => {
      const stream = respond('ping', { model: 'system', stream: true, signal: controller.signal });
      for await (const chunk of stream) {
        received.push(chunk.text);
        controller.abort();
      }
    })();

    await expect(run).rejects.toThrow(/^cancelled$/);
    expect(received).toEqual(['Partial']);
  });

  it('rejects a buffered request while the reply is in progress', async () => {
    const controller = new AbortController();
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"choices":[', () => setTimeout(() => controller.abort(), 5));
    };

    await expect(respond('ping', { signal: controller.signal })).rejects.toThrow('cancelled');
  });
});

describe('normal replies', () => {
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };

  it('leaves an existing streaming caller unchanged', async () => {
    reply = sse([delta('Hel'), delta('lo'), finish('stop'), DONE]);

    const { chunks, error } = await collect(
      respond('ping', { model: 'system', instructions: 'Be concise', stream: true }),
    );

    expect(error).toBeUndefined();
    expect(chunks).toEqual([
      { text: 'Hel', backend: 'fm-serve' },
      { text: 'lo', backend: 'fm-serve' },
    ]);
    expect(bodies).toEqual([
      {
        model: 'system',
        messages: [{ role: 'system', content: 'Be concise' }, ...messages],
        stream: true,
      },
    ]);
  });

  it('still accepts a clean end without a finish reason or [DONE]', async () => {
    reply = sse([delta('Hello')]);
    await expect(collect(respond('ping', { stream: true }))).resolves.toMatchObject({
      text: 'Hello',
      error: undefined,
    });
  });

  it('still rejects empty replies with the same messages', async () => {
    reply = sse([finish('stop'), DONE]);
    expect((await collect(respond('ping', { stream: true }))).error).toMatchObject({
      message: 'fm serve returned empty stream',
    });
    reply = json({ choices: [{ message: { content: '' } }] });
    await expect(respond('ping')).rejects.toThrow('fm serve returned empty response');
  });

  it('ends a stream with usage and the finish reason when asked', async () => {
    reply = sse([delta('Hello'), finish('stop'), frame({ choices: [], usage }), DONE]);

    const { chunks } = await collect(respond('ping', { stream: true, includeUsage: true }));

    expect(bodies[0]).toMatchObject({ stream_options: { include_usage: true } });
    expect(chunks).toEqual([
      { text: 'Hello', backend: 'fm-serve' },
      {
        text: '',
        backend: 'fm-serve',
        usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
        finishReason: 'stop',
      },
    ]);
  });

  it('returns usage and the finish reason from a buffered reply', async () => {
    reply = json({ choices: [{ message: { content: 'Hello' }, finish_reason: 'length' }], usage });

    await expect(respond('ping')).resolves.toEqual({
      text: 'Hello',
      backend: 'fm-serve',
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
      finishReason: 'length',
    });
  });

  it('omits usage when fm serve sends none or an unusable one', async () => {
    reply = json({ choices: [{ message: { content: 'Hello' } }], usage: { prompt_tokens: null } });
    await expect(respond('ping')).resolves.toEqual({ text: 'Hello', backend: 'fm-serve' });
  });

  it.each([false, true])('sends the output cap and sampling options (stream: %s)', async (stream) => {
    const options = { maxCompletionTokens: 20, temperature: 0, topP: 0.9, seed: 0 };
    reply = stream ? sse([delta('Hi'), DONE]) : json({ choices: [{ message: { content: 'Hi' } }] });

    if (stream) await collect(respond('ping', { ...options, stream: true }));
    else await respond('ping', options);

    expect(bodies).toEqual([
      { model: 'pcc', messages, stream, max_completion_tokens: 20, temperature: 0, top_p: 0.9, seed: 0 },
    ]);
  });

  it('forwards structured output, image input, and PCC reasoning effort', async () => {
    reply = json({ choices: [{ message: { content: '{"answer":"ok"}' } }] });
    await respond('Describe this', {
      model: 'pcc',
      responseFormat: {
        type: 'json_object',
        json_schema: {
          $schema: 'ignored',
          type: 'object',
          properties: { answer: { type: 'string' } },
          additionalProperties: false,
        },
      },
      reasoningEffort: 'high',
      image: 'https://example.com/photo.png',
    });

    expect(bodies[0]).toMatchObject({
      model: 'pcc',
      response_format: {
        type: 'json_object',
        json_schema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        },
      },
      reasoning_effort: 'high',
      image: 'https://example.com/photo.png',
    });
    expect(JSON.stringify(bodies[0])).not.toContain('$schema');
    expect(JSON.stringify(bodies[0])).not.toContain('additionalProperties');
  });

  it('omits reasoning effort for system model requests', async () => {
    reply = json({ choices: [{ message: { content: 'ok' } }] });
    await respond('ping', { model: 'system', reasoningEffort: 'high' });
    expect(bodies[0]).not.toHaveProperty('reasoning_effort');
  });

  it('delivers every chunk to a slow consumer before resolving', async () => {
    reply = sse([delta('a'), delta('b'), delta('c'), DONE]);
    const seen: string[] = [];

    const result = await fmServeChatCompletion(socketPath, {
      messages,
      stream: true,
      onText: async (chunk) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        seen.push(chunk);
      },
    });

    expect(seen).toEqual(['a', 'b', 'c']);
    expect(result.text).toBe('abc');
  });
});

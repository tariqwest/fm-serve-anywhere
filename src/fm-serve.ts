import http from 'node:http';
import type { FmModel, GenerationOptions, ModelAvailability, RespondOptions, TokenUsage } from './types.js';
import { sanitizeResponseFormat } from './response-format.js';
import { defaultFmServeSocket } from './config.js';

export type FmServeHealth = {
  status?: string;
  models?: Array<{ name: string; available: boolean; reason?: string }>;
};

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type FmServeCompletionOptions = GenerationOptions & Pick<RespondOptions, 'responseFormat' | 'image'> & {
  model?: FmModel;
  messages: ChatMessage[];
  stream?: boolean;
  /** Ask a stream for token usage. Buffered replies always carry it. */
  includeUsage?: boolean;
  signal?: AbortSignal;
  onText?: (chunk: string) => void | Promise<void>;
};

export type FmServeCompletion = {
  text: string;
  backend: 'fm-serve';
  usage?: TokenUsage;
  finishReason?: string;
};

type FmServeErrorDetails = {
  status?: number;
  code?: string;
  type?: string;
  partialText?: string;
};

/** `fm serve` reported an error, or its reply ended before it was complete. */
export class FmServeError extends Error {
  /** HTTP status, or the numeric code of an error sent inside a stream. */
  readonly status?: number;
  /** Code from `fm serve`, or `connection_closed` when the reply was cut off. */
  readonly code?: string;
  readonly type?: string;
  /** Streamed text received before the failure. Empty when there was none. */
  readonly partialText: string;

  constructor(message: string, details: FmServeErrorDetails = {}) {
    super(message);
    this.name = 'FmServeError';
    this.status = details.status;
    this.code = details.code;
    this.type = details.type;
    this.partialText = details.partialText ?? '';
  }
}

type ErrorPayload = { message?: string; code?: string; type?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readErrorPayload(value: unknown): ErrorPayload {
  if (typeof value === 'string') return { message: value };
  if (!isRecord(value)) return {};
  return {
    message: typeof value.message === 'string' ? value.message : undefined,
    code: value.code === undefined || value.code === null ? undefined : String(value.code),
    type: typeof value.type === 'string' ? value.type : undefined,
  };
}

function httpError(status: number, body: string): FmServeError {
  let payload: ErrorPayload = {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) payload = readErrorPayload(parsed.error);
  } catch {
    // Not JSON: report the body itself.
  }
  const { message, code, type } = payload;
  return new FmServeError(message || body.slice(0, 1000) || `fm serve HTTP ${status}`, {
    status,
    code,
    type,
  });
}

function streamError(payload: ErrorPayload, partialText: string): FmServeError {
  const { message, code, type } = payload;
  return new FmServeError(message || 'fm serve reported an error during the stream', {
    status: code && /^[45]\d\d$/.test(code) ? Number(code) : undefined,
    code,
    type,
    partialText,
  });
}

function connectionClosedError(partialText = ''): FmServeError {
  return new FmServeError('fm serve closed the connection before the reply was complete', {
    code: 'connection_closed',
    partialText,
  });
}

function readUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined;
  const { prompt_tokens, completion_tokens, total_tokens } = value;
  if (typeof prompt_tokens !== 'number' || typeof completion_tokens !== 'number') return undefined;
  return {
    promptTokens: prompt_tokens,
    completionTokens: completion_tokens,
    totalTokens: typeof total_tokens === 'number' ? total_tokens : prompt_tokens + completion_tokens,
  };
}

function requestJson(opts: {
  socketPath: string;
  method: string;
  urlPath: string;
  body?: unknown;
  signal?: AbortSignal;
  accept?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
    const req = http.request(
      {
        socketPath: opts.socketPath,
        path: opts.urlPath,
        method: opts.method,
        headers: {
          Accept: opts.accept ?? 'application/json',
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        const onCutOff = () => {
          if (res.complete) return;
          reject(
            opts.signal?.aborted
              ? new Error('fm serve request failed: cancelled')
              : connectionClosedError(),
          );
        };
        res.on('error', onCutOff);
        res.on('close', onCutOff);
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          if (!res.complete) return onCutOff();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', (err) => {
      reject(new Error(`fm serve request failed: ${err.message}`));
    });
    const onAbort = () => {
      req.destroy(new Error('cancelled'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('close', () => {
      opts.signal?.removeEventListener('abort', onAbort);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export async function fmServeHealth(
  socketPath: string = defaultFmServeSocket(),
  signal?: AbortSignal,
): Promise<FmServeHealth | null> {
  try {
    const res = await requestJson({
      socketPath,
      method: 'GET',
      urlPath: '/health',
      signal,
    });
    if (res.status < 200 || res.status >= 300) return null;
    return JSON.parse(res.body) as FmServeHealth;
  } catch {
    return null;
  }
}

export async function fmServeAvailable(
  socketPath: string = defaultFmServeSocket(),
  signal?: AbortSignal,
): Promise<ModelAvailability[] | null> {
  const health = await fmServeHealth(socketPath, signal);
  if (!health?.models?.length) return null;
  return health.models.map((m) => {
    const model: FmModel = m.name === 'pcc' ? 'pcc' : 'system';
    return {
      model,
      available: Boolean(m.available),
      reason: m.available ? undefined : (m.reason ?? 'unavailable via fm serve'),
      source: 'fm-serve' as const,
    };
  });
}

const SSE_BOUNDARY = /\r?\n\r?\n/;

export type ParsedSse = {
  text: string;
  /** The stream said it was finished, with a finish reason or `[DONE]`. */
  done: boolean;
  finishReason?: string;
  usage?: TokenUsage;
  error?: ErrorPayload;
};

/** Parse complete OpenAI-style SSE events. Stops at the first error. */
export function parseChatCompletionSse(raw: string): ParsedSse {
  const parsed: ParsedSse = { text: '', done: false };
  for (const block of raw.split(SSE_BOUNDARY)) {
    let isErrorEvent = false;
    for (const line of block.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('event:')) isErrorEvent = t.slice(6).trim() === 'error';
      if (!t.startsWith('data:')) continue;
      const data = t.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') {
        parsed.done = true;
        continue;
      }
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        if (isErrorEvent) return { ...parsed, error: { message: data } };
        continue;
      }
      if (!isRecord(event)) continue;
      const error = event.error || (isErrorEvent ? event : undefined);
      if (error) return { ...parsed, error: readErrorPayload(error) };

      const choice = (event as CompletionPayload).choices?.[0];
      const piece = choice?.delta?.content ?? choice?.message?.content;
      if (typeof piece === 'string') parsed.text += piece;
      if (choice?.finish_reason) {
        parsed.finishReason = choice.finish_reason;
        parsed.done = true;
      }
      const usage = readUsage(event.usage);
      if (usage) parsed.usage = usage;
    }
  }
  return parsed;
}

type CompletionPayload = {
  choices?: Array<{
    delta?: { content?: string | null };
    message?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: unknown;
};

export async function fmServeChatCompletion(
  socketPath: string,
  opts: FmServeCompletionOptions,
): Promise<FmServeCompletion> {
  const stream = Boolean(opts.stream && opts.onText);
  // Unset options are undefined here, so JSON.stringify leaves them out.
  const body = {
    model: opts.model ?? 'pcc',
    messages: opts.messages,
    stream,
    max_completion_tokens: opts.maxCompletionTokens,
    temperature: opts.temperature,
    top_p: opts.topP,
    seed: opts.seed,
    reasoning_effort: (opts.model ?? 'pcc') === 'pcc' ? opts.reasoningEffort : undefined,
    response_format: opts.responseFormat ? sanitizeResponseFormat(opts.responseFormat) : undefined,
    image: opts.image,
    stream_options: stream && opts.includeUsage ? { include_usage: true } : undefined,
  };

  if (!stream) {
    const res = await requestJson({
      socketPath,
      method: 'POST',
      urlPath: '/v1/chat/completions',
      body,
      signal: opts.signal,
    });
    if (res.status >= 400) throw httpError(res.status, res.body);
    const parsed = JSON.parse(res.body) as CompletionPayload;
    const choice = parsed.choices?.[0];
    const text = choice?.message?.content ?? '';
    if (!text) throw new Error('fm serve returned empty response');
    await opts.onText?.(text);
    return completion(text, readUsage(parsed.usage), choice?.finish_reason);
  }

  return new Promise<FmServeCompletion>((resolve, reject) => {
    let ended = false;
    let done = false;
    let text = '';
    let usage: TokenUsage | undefined;
    let finishReason: string | undefined;
    let deliveries: Promise<void> = Promise.resolve();
    const payload = JSON.stringify(body);

    /** The first outcome wins, and is reported after all received text is delivered. */
    const end = (error?: Error) => {
      if (ended) return;
      ended = true;
      const outcome = error && opts.signal?.aborted ? new Error('cancelled') : error;
      deliveries
        .then(() => {
          if (outcome) throw outcome;
          if (!text) throw new Error('fm serve returned empty stream');
          resolve(completion(text, usage, finishReason));
        })
        .catch((err) => reject(err instanceof Error ? err : new Error(String(err))));
      if (error) httpReq.destroy();
    };

    const consume = (raw: string) => {
      const parsed = parseChatCompletionSse(raw);
      done ||= parsed.done;
      usage = parsed.usage ?? usage;
      finishReason = parsed.finishReason ?? finishReason;
      if (parsed.text) {
        text += parsed.text;
        deliveries = deliveries.then(() => opts.onText?.(parsed.text));
      }
      if (parsed.error) end(streamError(parsed.error, text));
    };

    const httpReq = http.request(
      {
        socketPath,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let buffer = '';
        const finishBody = () => {
          if (ended) return;
          if (status >= 400) return end(httpError(status, buffer));
          if (buffer.trim()) consume(buffer);
          end(res.complete || done ? undefined : connectionClosedError(text));
        };
        res.setEncoding('utf8');
        // A dropped connection skips 'end', so every way out goes through finishBody.
        res.on('error', finishBody);
        res.on('close', finishBody);
        res.on('end', finishBody);
        res.on('data', (chunk: string) => {
          if (ended) return;
          buffer += chunk;
          if (status >= 400) return;
          const events = buffer.split(SSE_BOUNDARY);
          buffer = events.pop() ?? '';
          for (const event of events) {
            if (!ended) consume(event);
          }
        });
      },
    );

    httpReq.on('error', (err) => end(new Error(`fm serve stream failed: ${err.message}`)));

    const onAbort = () => {
      httpReq.destroy(new Error('cancelled'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    httpReq.on('close', () => opts.signal?.removeEventListener('abort', onAbort));
    httpReq.write(payload);
    httpReq.end();
  });
}

function completion(
  text: string,
  usage: TokenUsage | undefined,
  finishReason: string | null | undefined,
): FmServeCompletion {
  return {
    text,
    backend: 'fm-serve',
    ...(usage ? { usage } : {}),
    ...(finishReason ? { finishReason } : {}),
  };
}

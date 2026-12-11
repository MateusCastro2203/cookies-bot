// Fake driver: replies from a script, without calling any model.
// It lets the core be tested deterministically and keeps one engine always
// available while the real ones are not wired in yet.
//
// A scripted reply may also name tools to call. The fake then does what a real
// engine does: it calls them on the core's gateway over HTTP, with the turn's
// token. That makes it a second engine reaching the same tools the same way.

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Driver, DriverOutput, McpEndpoint, ProbeResult, TurnInput } from './driver.ts';

const scriptSchema = z.strictObject({
  delayMs: z.number().int().nonnegative(),
  replies: z.array(
    z.strictObject({
      /** Regex tested against the prompt; the first matching entry wins. */
      match: z.string().min(1),
      chunks: z.array(z.string()).optional(),
      /** When present, the turn fails with this message after the first chunk. */
      error: z.string().optional(),
      /** Tools to call on the gateway, in order; what they return is added to the answer. */
      calls: z.array(z.strictObject({ tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()).default({}) })).optional(),
    }),
  ),
});

export type FakeScript = z.infer<typeof scriptSchema>;

export async function loadFakeScript(path: string): Promise<FakeScript> {
  return scriptSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

function abortError(): DOMException {
  return new DOMException('turn cancelled', 'AbortError');
}

/** Waits `ms`, rejecting with AbortError as soon as the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** One tools/call on the gateway, as a line of text for the answer. Only a cancel makes it throw. */
async function callTool(
  endpoint: McpEndpoint | null,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) throw abortError();
  if (endpoint === null) return `[${tool}] not called: this turn has no gateway`;
  try {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal,
    });
    const body = await res.text();
    if (!res.ok) return `[${tool}] failed: HTTP ${res.status}`;
    // The gateway answers a call as an event stream; the result is its last `data:` line.
    const data = body.split('\n').filter((line) => line.startsWith('data: ')).at(-1);
    const message = JSON.parse(data === undefined ? body : data.slice('data: '.length)) as {
      result?: { content?: { text?: string }[]; isError?: boolean };
      error?: { message?: string };
    };
    if (message.error) return `[${tool}] failed: ${message.error.message ?? 'error'}`;
    const text = message.result?.content?.[0]?.text ?? '';
    return `[${tool}] ${message.result?.isError ? 'error: ' : ''}${text}`;
  } catch (error) {
    if (signal.aborted) throw abortError();
    return `[${tool}] failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Asks for the tool list and drops the answer: the fake has no model to show it to. Never throws. */
async function listTools(endpoint: McpEndpoint, signal: AbortSignal): Promise<void> {
  try {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }),
      signal,
    });
    await res.text();
  } catch {
    // No gateway, or the turn was cancelled; the caller checks the signal.
  }
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export class FakeDriver implements Driver {
  readonly id = 'fake';
  private readonly delayMs: number;
  private readonly replies: Array<{
    regex: RegExp;
    chunks: string[];
    error: string | null;
    calls: { tool: string; arguments: Record<string, unknown> }[];
  }>;

  constructor(script: FakeScript) {
    this.delayMs = script.delayMs;
    this.replies = script.replies.map((reply) => ({
      regex: new RegExp(reply.match),
      chunks: reply.chunks ?? [],
      error: reply.error ?? null,
      calls: reply.calls ?? [],
    }));
  }

  async probe(): Promise<ProbeResult> {
    return { installed: true, loggedIn: true, models: ['fast', 'careful'] };
  }

  async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
    const { signal } = input;
    if (signal.aborted) throw abortError();

    // What every real engine does first: ask the gateway which tools there are.
    if (input.mcpEndpoint !== null) await listTools(input.mcpEndpoint, signal);
    if (signal.aborted) throw abortError();

    const scripted = this.replies.find((reply) => reply.regex.test(input.prompt));
    const chunks = scripted
      ? [...scripted.chunks]
      : (`[fake/${input.model}] ${input.prompt}`.match(/\s*\S+/g) ?? []);
    const error = scripted?.error ?? null;
    for (const call of scripted?.calls ?? []) {
      chunks.push(`\n${await callTool(input.mcpEndpoint, call.tool, call.arguments, signal)}`);
    }

    let text = '';
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) await sleep(this.delayMs, signal);
      if (signal.aborted) throw abortError();
      text += chunk;
      yield { type: 'text.delta', data: { text: chunk } };
      if (error !== null) throw new Error(error);
    }
    if (error !== null) throw new Error(error);
    if (signal.aborted) throw abortError();

    yield { type: 'text.done', data: { text } };
    yield {
      type: 'turn.usage',
      data: { inputTokens: countWords(input.prompt), outputTokens: countWords(text) },
    };
  }
}

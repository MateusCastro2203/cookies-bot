// Fake driver: replies from a script, without calling any model.
// It lets the core be tested deterministically and keeps one engine always
// available while the real ones are not wired in yet.

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Driver, DriverOutput, ProbeResult, TurnInput } from './driver.ts';

const scriptSchema = z.strictObject({
  delayMs: z.number().int().nonnegative(),
  replies: z.array(
    z.strictObject({
      /** Regex tested against the prompt; the first matching entry wins. */
      match: z.string().min(1),
      chunks: z.array(z.string()).optional(),
      /** When present, the turn fails with this message after the first chunk. */
      error: z.string().optional(),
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

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export class FakeDriver implements Driver {
  readonly id = 'fake';
  private readonly delayMs: number;
  private readonly replies: Array<{ regex: RegExp; chunks: string[]; error: string | null }>;

  constructor(script: FakeScript) {
    this.delayMs = script.delayMs;
    this.replies = script.replies.map((reply) => ({
      regex: new RegExp(reply.match),
      chunks: reply.chunks ?? [],
      error: reply.error ?? null,
    }));
  }

  async probe(): Promise<ProbeResult> {
    return { installed: true, loggedIn: true, models: ['fast', 'careful'] };
  }

  async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
    const { signal } = input;
    if (signal.aborted) throw abortError();

    const scripted = this.replies.find((reply) => reply.regex.test(input.prompt));
    const chunks = scripted
      ? scripted.chunks
      : (`[fake/${input.model}] ${input.prompt}`.match(/\s*\S+/g) ?? []);
    const error = scripted?.error ?? null;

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

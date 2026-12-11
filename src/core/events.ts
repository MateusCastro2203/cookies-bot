// Canonical event: the single format the core uses to describe what happened.
// Drivers translate each engine's native protocol into this; the log, the CLI
// and the window all consume the same stream.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Thread ids become file names, so the format is deliberately strict. */
export const THREAD_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const base = {
  id: z.string().min(1),
  ts: z.iso.datetime(),
  threadId: z.string().regex(THREAD_ID_RE),
  turnId: z.string().min(1).nullable(),
  botId: z.string().min(1).nullable(),
};

const textData = z.strictObject({ text: z.string() });

const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('user.message'), data: textData }),
  z.strictObject({
    ...base,
    type: z.literal('turn.started'),
    data: z.strictObject({ engine: z.string().min(1), model: z.string().min(1) }),
  }),
  z.strictObject({ ...base, type: z.literal('text.delta'), data: textData }),
  z.strictObject({ ...base, type: z.literal('text.done'), data: textData }),
  z.strictObject({
    ...base,
    type: z.literal('turn.usage'),
    data: z.strictObject({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    }),
  }),
  z.strictObject({ ...base, type: z.literal('turn.completed'), data: z.strictObject({}) }),
  z.strictObject({
    ...base,
    type: z.literal('turn.failed'),
    data: z.strictObject({
      code: z.enum(['cancelled', 'driver_error']),
      message: z.string(),
    }),
  }),
  z.strictObject({
    ...base,
    type: z.literal('session.ref'),
    data: z.strictObject({ engine: z.string().min(1), sessionRef: z.string().min(1).max(200) }),
  }),
]);

export type EventType =
  | 'user.message'
  | 'turn.started'
  | 'text.delta'
  | 'text.done'
  | 'turn.usage'
  | 'turn.completed'
  | 'turn.failed'
  | 'session.ref';

export type EventData = {
  'user.message': { text: string };
  'turn.started': { engine: string; model: string };
  'text.delta': { text: string };
  'text.done': { text: string };
  'turn.usage': { inputTokens: number; outputTokens: number };
  'turn.completed': Record<string, never>;
  'turn.failed': { code: 'cancelled' | 'driver_error'; message: string };
  /** The engine's own conversation id, kept so a later turn can continue it. */
  'session.ref': { engine: string; sessionRef: string };
};

export type CanonicalEvent<T extends EventType = EventType> = {
  [K in T]: {
    id: string;
    /** ISO 8601 in UTC. */
    ts: string;
    threadId: string;
    /** null only for `user.message`. */
    turnId: string | null;
    botId: string | null;
    type: K;
    data: EventData[K];
  };
}[T];

export type EventContext = {
  threadId: string;
  turnId: string | null;
  botId: string | null;
};

/** Validates an unknown value (a file line, a network body). Throws if it is not an event. */
export function parseEvent(raw: unknown): CanonicalEvent {
  return eventSchema.parse(raw) as CanonicalEvent;
}

export function makeEvent<T extends EventType>(
  type: T,
  ctx: EventContext,
  data: EventData[T],
): CanonicalEvent<T> {
  return {
    id: randomUUID(),
    ts: new Date().toISOString(),
    threadId: ctx.threadId,
    turnId: ctx.turnId,
    botId: ctx.botId,
    type,
    data,
  } as CanonicalEvent<T>;
}

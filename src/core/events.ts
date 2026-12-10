// Evento canônico: o único formato em que o núcleo descreve o que aconteceu.
// Drivers traduzem o protocolo nativo de cada engine para isto; log, CLI e
// janela consomem o mesmo fluxo.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Ids de thread viram nome de arquivo, então o formato é restrito de propósito. */
export const THREAD_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const base = {
  id: z.string().min(1),
  ts: z.iso.datetime(),
  threadId: z.string().regex(THREAD_ID_RE),
  turnId: z.string().min(1).nullable(),
  botId: z.string().min(1).nullable(),
};

const texto = z.strictObject({ text: z.string() });

const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('user.message'), data: texto }),
  z.strictObject({
    ...base,
    type: z.literal('turn.started'),
    data: z.strictObject({ engine: z.string().min(1), model: z.string().min(1) }),
  }),
  z.strictObject({ ...base, type: z.literal('text.delta'), data: texto }),
  z.strictObject({ ...base, type: z.literal('text.done'), data: texto }),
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
]);

export type EventType =
  | 'user.message'
  | 'turn.started'
  | 'text.delta'
  | 'text.done'
  | 'turn.usage'
  | 'turn.completed'
  | 'turn.failed';

export type EventData = {
  'user.message': { text: string };
  'turn.started': { engine: string; model: string };
  'text.delta': { text: string };
  'text.done': { text: string };
  'turn.usage': { inputTokens: number; outputTokens: number };
  'turn.completed': Record<string, never>;
  'turn.failed': { code: 'cancelled' | 'driver_error'; message: string };
};

export type CanonicalEvent<T extends EventType = EventType> = {
  [K in T]: {
    id: string;
    /** ISO 8601 em UTC. */
    ts: string;
    threadId: string;
    /** null somente em `user.message`. */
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

/** Valida um valor desconhecido (linha de arquivo, corpo de rede). Lança se não for um evento. */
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

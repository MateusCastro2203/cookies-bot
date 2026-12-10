// HTTP API of the core.
// Commands go in as plain HTTP requests; everything that happens comes out
// through one SSE stream. Clients never talk to an engine directly.
//
// Errors are stable English codes ({ error: 'turn_active' }), not sentences:
// the window owns the wording and its language.

import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { EventBus } from '../core/bus.ts';
import type { CanonicalEvent } from '../core/events.ts';
import { InvalidThreadIdError } from '../core/store.ts';
import { TurnActiveError, UnknownBotError, type Harness } from '../harness/harness.ts';

const MAX_TEXT_LENGTH = 200_000;
const PING_INTERVAL_MS = 15_000;
/** A client this far behind is dropped; it reconnects and re-reads the history. */
const MAX_PENDING_EVENTS = 5_000;

const messageBody = z.object({
  botId: z.string().min(1),
  text: z
    .string()
    .max(MAX_TEXT_LENGTH)
    .refine((value) => value.trim() !== ''),
});

export type AppDeps = {
  harness: Harness;
  bus: EventBus;
  /** Per-launch secret. Without it any page open in the browser could drive the core. */
  token: string;
  allowedOrigins: string[];
};

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createApp(deps: AppDeps): Hono {
  const { harness, bus, token, allowedOrigins } = deps;
  const app = new Hono();

  // CORS runs first so a preflight (which carries no token) is answered here.
  app.use(
    '*',
    cors({
      origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
    }),
  );

  app.get('/health', (c) => c.json({ ok: true }));

  app.use('*', async (c, next) => {
    if (!tokenMatches(c.req.header('Authorization'), token)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  });

  app.get('/bots', (c) => c.json({ bots: harness.listBots() }));

  app.get('/threads/:id/events', async (c) => {
    return c.json({ events: await harness.history(c.req.param('id')) });
  });

  app.post('/threads/:id/messages', async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    const body = messageBody.safeParse(raw);
    if (!body.success) return c.json({ error: 'invalid_body' }, 400);

    const { turnId } = await harness.sendMessage({
      threadId: c.req.param('id'),
      botId: body.data.botId,
      text: body.data.text,
    });
    return c.json({ turnId }, 202);
  });

  app.post('/turns/:id/cancel', (c) => {
    return c.json({ cancelled: harness.cancelTurn(c.req.param('id')) });
  });

  app.get('/events', (c) => {
    return streamSSE(c, async (stream) => {
      const pending: CanonicalEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;

      const unsubscribe = bus.subscribe((event) => {
        pending.push(event);
        wake?.();
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
        wake?.();
      });

      try {
        // Tells the client the subscription is live, so it can fetch history
        // knowing no event will fall in the gap.
        await stream.write(': connected\n\n');
        while (!closed) {
          while (pending.length > 0 && !closed) {
            if (pending.length > MAX_PENDING_EVENTS) {
              closed = true;
              break;
            }
            await stream.write(`data: ${JSON.stringify(pending.shift())}\n\n`);
          }
          if (closed) break;

          const timedOut = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), PING_INTERVAL_MS);
            timer.unref?.();
            wake = () => {
              clearTimeout(timer);
              resolve(false);
            };
          });
          wake = null;
          if (timedOut && !closed) await stream.write(': ping\n\n');
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  app.onError((error, c) => {
    if (error instanceof InvalidThreadIdError) return c.json({ error: 'invalid_thread_id' }, 400);
    if (error instanceof UnknownBotError) return c.json({ error: 'unknown_bot' }, 404);
    if (error instanceof TurnActiveError) return c.json({ error: 'turn_active' }, 409);
    console.error('api: unexpected error', error);
    return c.json({ error: 'internal' }, 500);
  });

  return app;
}

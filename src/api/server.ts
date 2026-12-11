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
import type { Driver, ProbeResult } from '../drivers/driver.ts';
import type { Gateway } from '../gateway/gateway.ts';
import { mountGateway } from '../gateway/http.ts';
import type { TurnTokens } from '../gateway/tokens.ts';
import { EngineUnavailableError, TurnActiveError, UnknownBotError, type Harness } from '../harness/harness.ts';
import type { McpServerEntry } from '../registry/mcp-catalog.ts';
import { BotLimitError, INTERNAL_TOOLS, InvalidBotError, type BotInput, type BotRegistry } from '../registry/registry.ts';

const MAX_TEXT_LENGTH = 200_000;
const PING_INTERVAL_MS = 15_000;
/** A client this far behind is dropped; it reconnects and re-reads the history. */
const MAX_PENDING_EVENTS = 5_000;
/** Probing an engine starts a process; the answer is reused for this long. */
const PROBE_CACHE_MS = 30_000;

/** Thrown when a bot with a turn running is edited or deleted. */
class BotBusyError extends Error {}

const messageBody = z.object({
  botId: z.string().min(1),
  text: z
    .string()
    .max(MAX_TEXT_LENGTH)
    .refine((value) => value.trim() !== ''),
});

// Shape only. Strict on purpose: a body cannot carry an id, a command or
// anything else the registry does not expect. Values are judged by the registry.
const botBody = z.strictObject({
  name: z.string(),
  instructions: z.string(),
  model: z.string(),
  mcpServers: z.array(z.string()),
  internalTools: z.array(z.string()).optional(),
});

export type AppDeps = {
  harness: Harness;
  registry: Pick<BotRegistry, 'create' | 'update' | 'remove'>;
  drivers: Record<string, Driver>;
  mcpCatalog: Record<string, McpServerEntry>;
  bus: EventBus;
  /** Per-launch secret. Without it any page open in the browser could drive the core. */
  token: string;
  allowedOrigins: string[];
  /** The MCP endpoint for engines. Optional so the API can be tested without it. */
  gateway?: { gateway: Pick<Gateway, 'listTools' | 'callTool'>; tokens: TurnTokens };
};

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createApp(deps: AppDeps): Hono {
  const { harness, bus, registry, drivers, mcpCatalog, token, allowedOrigins } = deps;

  let probed: { at: number; result: Promise<({ id: string } & ProbeResult)[]> } | null = null;
  function probeEngines() {
    if (probed === null || Date.now() - probed.at > PROBE_CACHE_MS) {
      const result = Promise.all(
        Object.entries(drivers).map(async ([id, driver]) => {
          // An engine that cannot even be probed is, for the window, not installed.
          const probe = await driver.probe().catch(() => ({ installed: false, loggedIn: false, models: [] }));
          return { id, installed: probe.installed, loggedIn: probe.loggedIn, models: probe.models };
        }),
      );
      probed = { at: Date.now(), result };
    }
    return probed.result;
  }
  const app = new Hono();

  // The gateway route comes before everything else: it has its own auth (a turn
  // token, not the window's) and must not get the CORS headers a page needs.
  if (deps.gateway) mountGateway(app, deps.gateway);

  // CORS runs first so a preflight (which carries no token) is answered here.
  app.use(
    '*',
    cors({
      origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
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

  // Runs inside the registry's queue, right before the change, so a turn that
  // started while the request waited is still seen.
  function refuseIfBusy(botId: string): void {
    if (harness.isBotBusy(botId)) throw new BotBusyError();
  }

  app.post('/bots', async (c) => {
    const body = botBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: 'invalid_body' }, 400);
    return c.json({ bot: await registry.create(body.data as BotInput) }, 201);
  });

  app.put('/bots/:id', async (c) => {
    const body = botBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: 'invalid_body' }, 400);
    const id = c.req.param('id');
    return c.json({ bot: await registry.update(id, body.data as BotInput, () => refuseIfBusy(id)) });
  });

  // The conversation stays on disk: deleting a bot only removes its configuration.
  app.delete('/bots/:id', async (c) => {
    const id = c.req.param('id');
    await registry.remove(id, () => refuseIfBusy(id));
    return c.json({ deleted: true });
  });

  app.get('/engines', async (c) => c.json({ engines: await probeEngines() }));

  // Name and description only: how a server is started never leaves the core.
  app.get('/mcp-servers', (c) =>
    c.json({ servers: Object.values(mcpCatalog).map(({ name, description }) => ({ name, description })) }),
  );

  /** Tools of the core itself that a bot can be given. The window shows them as checkboxes. */
  app.get('/internal-tools', (c) => c.json({ tools: INTERNAL_TOOLS }));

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
    if (error instanceof InvalidBotError) return c.json({ error: 'invalid_bot', field: error.field }, 400);
    if (error instanceof EngineUnavailableError) return c.json({ error: 'engine_unavailable' }, 409);
    if (error instanceof BotBusyError) return c.json({ error: 'bot_busy' }, 409);
    if (error instanceof BotLimitError) return c.json({ error: 'bot_limit' }, 409);
    console.error('api: unexpected error', error);
    return c.json({ error: 'internal' }, 500);
  });

  return app;
}

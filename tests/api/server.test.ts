import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../../src/api/server.ts';
import { EventBus } from '../../src/core/bus.ts';
import type { CanonicalEvent } from '../../src/core/events.ts';
import { ThreadStore } from '../../src/core/store.ts';
import { FakeDriver } from '../../src/drivers/fake.ts';
import type { Driver } from '../../src/drivers/driver.ts';
import { TurnTokens } from '../../src/gateway/tokens.ts';
import { Harness, type BotConfig } from '../../src/harness/harness.ts';
import { BotRegistry } from '../../src/registry/registry.ts';

const TOKEN = 'test-token';
const ORIGIN = 'http://localhost:5173';
const auth = { Authorization: `Bearer ${TOKEN}` };

const bots: BotConfig[] = [
  { id: 'a', name: 'Bot A', instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] },
  { id: 'b', name: 'Bot B', instructions: '', model: 'fake/careful', mcpServers: [], internalTools: [] },
];
const notesEntry = {
  name: 'notes',
  description: { pt: 'Notas', en: 'Notes' },
  command: '/secret/bin/node',
  args: ['/secret/path/notes.mjs'],
  env: { NOTES_DIR: '/secret/notes' },
};

let root: string;
let bus: EventBus;
let harness: Harness;
let registry: BotRegistry;
let probes: number;
let tokens: TurnTokens;
let app: ReturnType<typeof createApp>;

async function build(delayMs = 0, limit?: BotConfig[]) {
  bus = new EventBus();
  probes = 0;
  const fake = new FakeDriver({
    delayMs,
    replies: [{ match: '^long', chunks: Array.from({ length: 30 }, (_, i) => `w${i} `) }],
  });
  const missing: Driver = {
    id: 'missing',
    async probe() {
      probes += 1;
      return { installed: false, loggedIn: false, models: [] };
    },
    async *runTurn() {},
  };
  const broken: Driver = {
    id: 'broken',
    async probe() {
      throw new Error('probe exploded');
    },
    async *runTurn() {},
  };
  const drivers = { fake, missing, broken };
  registry = await BotRegistry.open({
    file: join(root, `bots-${Math.random().toString(36).slice(2)}.json`),
    defaults: limit ?? bots,
    engines: () => ({ fake: ['fast', 'careful'] }),
    mcpServers: ['notes'],
  });
  tokens = new TurnTokens();
  harness = new Harness({ bus, store: new ThreadStore(root), drivers, bots: registry, tokens });
  app = createApp({
    harness,
    bus,
    registry,
    drivers,
    mcpCatalog: { notes: notesEntry },
    token: TOKEN,
    allowedOrigins: [ORIGIN],
    gateway: { tokens, gateway: { listTools: async () => [], callTool: async () => ({ text: 'ran', isError: false }) } },
  });
}

function send(method: 'PUT' | 'DELETE', path: string, body?: unknown, headers: Record<string, string> = auth) {
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = auth) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Reads an SSE response until `until` returns true, then closes the connection. */
async function readSse(res: Response, until: (events: CanonicalEvent[]) => boolean) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: CanonicalEvent[] = [];
  let raw = '';
  let buffer = '';
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buffer += chunk;
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
    }
  }
  await reader.cancel();
  return { events, raw };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cookies-api-'));
  await build();
});

afterEach(async () => {
  await harness.idle();
  await rm(root, { recursive: true, force: true });
});

describe('two tokens, two worlds', () => {
  const grant = { threadId: 'dm-a', turnId: 't1', botId: 'a', rootTurnId: 't1', depth: 0, signal: new AbortController().signal };
  const list = (headers: Record<string, string>) =>
    app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });

  test('the window token does not open the gateway', async () => {
    expect((await list(auth)).status).toBe(401);
  });

  test('a turn token opens the gateway and nothing else', async () => {
    const turn = { Authorization: `Bearer ${tokens.issue(grant)}` };
    expect((await list(turn)).status).toBe(200);
    for (const path of ['/bots', '/engines', '/threads/dm-a/events', '/events']) {
      expect((await app.request(path, { headers: turn })).status).toBe(401);
    }
    expect((await post('/bots', { name: 'X', instructions: '', model: 'fake/fast', mcpServers: [] }, turn)).status).toBe(401);
    expect((await send('DELETE', '/bots/a', undefined, turn)).status).toBe(401);
  });

  test('the gateway never answers a page: no CORS headers, preflight refused, Origin refused', async () => {
    const preflight = await app.request('/mcp', {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' },
    });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

    const fromPage = await list({ Authorization: `Bearer ${tokens.issue(grant)}`, Origin: ORIGIN });
    expect(fromPage.status).toBe(403);
    expect(fromPage.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('auth', () => {
  test('GET /health answers without a token', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test.each(['/bots', '/threads/dm-a/events', '/events'])('GET %s without a token → 401', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  test.each(['Bearer wrong', 'Bearer ', 'Basic test-token', 'test-token', `Bearer ${TOKEN}x`])(
    'Authorization %j → 401',
    async (value) => {
      const res = await app.request('/bots', { headers: { Authorization: value } });
      expect(res.status).toBe(401);
    },
  );

  test('POST without a token → 401 and no turn starts', async () => {
    const res = await post('/threads/dm-a/messages', { botId: 'a', text: 'hi' }, {});
    expect(res.status).toBe(401);
    expect(await harness.history('dm-a')).toEqual([]);
  });
});

describe('bots and history', () => {
  test('GET /bots lists the bots', async () => {
    const res = await app.request('/bots', { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bots });
  });

  test('GET events of a thread with no history returns an empty list', async () => {
    const res = await app.request('/threads/dm-a/events', { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ events: [] });
  });

  test.each(['..%2Fx', 'A', 'a%2Fb', 'a.b'])('GET events with threadId %s → 400', async (id) => {
    const res = await app.request(`/threads/${id}/events`, { headers: auth });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_thread_id' });
  });
});

describe('messages', () => {
  test('POST message → 202 and the turn shows up in GET events', async () => {
    const res = await post('/threads/dm-a/messages', { botId: 'a', text: 'hello' });
    expect(res.status).toBe(202);
    const { turnId } = (await res.json()) as { turnId: string };
    expect(turnId).toMatch(/^[0-9a-f-]{36}$/);

    await harness.idle();
    const history = await app.request('/threads/dm-a/events', { headers: auth });
    const { events } = (await history.json()) as { events: CanonicalEvent[] };
    expect(events[0]).toMatchObject({ type: 'user.message', data: { text: 'hello' } });
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', turnId });
  });

  test.each([
    {},
    { botId: 'a' },
    { text: 'hi' },
    { botId: 'a', text: '' },
    { botId: 'a', text: '   \n ' },
    { botId: 5, text: 'hi' },
    { botId: 'a', text: 'x'.repeat(200_001) },
    [],
    'not json at all',
  ])('body %j → 400 invalid_body', async (body) => {
    const res = await post('/threads/dm-a/messages', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_body' });
    expect(await harness.history('dm-a')).toEqual([]);
  });

  test('an unknown bot → 404', async () => {
    const res = await post('/threads/dm-a/messages', { botId: 'nobody', text: 'hi' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown_bot' });
  });

  test('a thread with an active turn → 409', async () => {
    await build(10);
    await post('/threads/dm-a/messages', { botId: 'a', text: 'long story' });
    const res = await post('/threads/dm-a/messages', { botId: 'a', text: 'again' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'turn_active' });
  });

  test.each(['..%2Fx', 'A', 'a%2Fb'])('POST message with threadId %s → 400', async (id) => {
    const res = await post(`/threads/${id}/messages`, { botId: 'a', text: 'hi' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_thread_id' });
  });

  test('the message text is stored exactly as sent, without trimming', async () => {
    await post('/threads/dm-a/messages', { botId: 'a', text: '  spaced  ' });
    await harness.idle();
    const events = await harness.history('dm-a');
    expect(events[0]!.data).toEqual({ text: '  spaced  ' });
  });
});

describe('cancel', () => {
  test('cancelling an active turn → cancelled true', async () => {
    await build(10);
    const sent = await post('/threads/dm-a/messages', { botId: 'a', text: 'long story' });
    const { turnId } = (await sent.json()) as { turnId: string };

    const res = await post(`/turns/${turnId}/cancel`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: true });

    await harness.idle();
    const events = await harness.history('dm-a');
    expect(events.at(-1)).toMatchObject({ type: 'turn.failed', data: { code: 'cancelled' } });
  });

  test('cancelling a turn that does not exist → cancelled false', async () => {
    const res = await post('/turns/never-existed/cancel', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: false });
  });
});

describe('SSE', () => {
  test('GET /events delivers the events of a turn as data lines', async () => {
    const res = await app.request('/events', { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reading = readSse(res, (events) => events.some((e) => e.type === 'turn.completed'));
    await post('/threads/dm-a/messages', { botId: 'a', text: 'hello there' });
    const { events, raw } = await reading;

    expect(events.map((e) => e.type)).toEqual([
      'user.message',
      'turn.started',
      'text.delta',
      'text.delta',
      'text.delta',
      'text.done',
      'turn.usage',
      'turn.completed',
    ]);
    expect(events).toEqual(await harness.history('dm-a'));
    expect(raw.startsWith(': connected\n\n')).toBe(true);
  });

  test('closing the SSE connection removes the bus subscription', async () => {
    const before = bus.listenerCount;
    const res = await app.request('/events', { headers: auth });
    const reader = res.body!.getReader();
    await reader.read();
    expect(bus.listenerCount).toBe(before + 1);

    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(bus.listenerCount).toBe(before);
  });

  test('two SSE clients both receive every event', async () => {
    const first = await app.request('/events', { headers: auth });
    const second = await app.request('/events', { headers: auth });
    const done = (events: CanonicalEvent[]) => events.some((e) => e.type === 'turn.completed');
    const readings = Promise.all([readSse(first, done), readSse(second, done)]);

    await post('/threads/dm-a/messages', { botId: 'a', text: 'hello' });
    const [a, b] = await readings;

    expect(a.events).toEqual(b.events);
    expect(a.events.length).toBeGreaterThan(3);
  });
});

describe('CORS and fallbacks', () => {
  test('an allowed origin gets the CORS header', async () => {
    const res = await app.request('/bots', { headers: { ...auth, Origin: ORIGIN } });
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  test('an origin outside the list gets no CORS header', async () => {
    const res = await app.request('/bots', { headers: { ...auth, Origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('a preflight from an allowed origin passes without a token and allows Authorization', async () => {
    const res = await app.request('/threads/dm-a/messages', {
      method: 'OPTIONS',
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization');
  });

  test('an unknown route → 404 not_found', async () => {
    const res = await app.request('/nope', { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});

describe('managing bots', () => {
  const valid = { name: 'Helper', instructions: 'help', model: 'fake/fast', mcpServers: ['notes'], internalTools: [] };

  test('POST /bots creates a bot that is then listed and can answer', async () => {
    const res = await post('/bots', valid);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ bot: { id: 'helper', ...valid } });

    const listed = (await (await app.request('/bots', { headers: auth })).json()) as { bots: BotConfig[] };
    expect(listed.bots.map((bot) => bot.id)).toEqual(['a', 'b', 'helper']);
    expect((await post('/threads/dm-helper/messages', { botId: 'helper', text: 'hi' })).status).toBe(202);
  });

  test('PUT /bots/:id replaces everything but the id', async () => {
    const res = await send('PUT', '/bots/a', { ...valid, name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bot: { id: 'a', ...valid, name: 'Renamed' } });
    expect(registry.get('a')!.name).toBe('Renamed');
  });

  test('DELETE /bots/:id removes the bot and keeps its conversation on disk', async () => {
    await post('/threads/dm-a/messages', { botId: 'a', text: 'hi' });
    await harness.idle();

    const res = await send('DELETE', '/bots/a');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(registry.get('a')).toBeNull();
    expect((await harness.history('dm-a')).length).toBeGreaterThan(0);
    expect((await post('/threads/dm-a/messages', { botId: 'a', text: 'hi' })).status).toBe(404);
  });

  test.each([
    ['name', { name: '  ' }],
    ['name', { name: 'bot a' }],
    ['instructions', { instructions: 'x'.repeat(20_001) }],
    ['model', { model: 'fake/huge' }],
    ['model', { model: 'missing/x' }],
    ['mcpServers', { mcpServers: ['nope'], internalTools: [] }],
  ])('a bad %s → 400 invalid_bot naming the field', async (field, change) => {
    for (const res of [await post('/bots', { ...valid, ...change }), await send('PUT', '/bots/b', { ...valid, ...change })]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_bot', field });
    }
    expect(registry.list()).toEqual(bots);
  });

  test.each([
    ['a missing field', { name: 'x', instructions: '', model: 'fake/fast' }],
    ['an extra field', { ...valid, id: 'chosen' }],
    ['a command smuggled in', { ...valid, command: '/bin/sh' }],
    ['servers as objects', { ...valid, mcpServers: [{ name: 'x', command: '/bin/sh' }], internalTools: [] }],
    ['a number for the name', { ...valid, name: 7 }],
    ['not an object', 'hello'],
    ['broken JSON', '{"name":'],
  ])('a body with %s → 400 invalid_body and nothing changes', async (_name, body) => {
    for (const res of [await post('/bots', body), await app.request('/bots/a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...auth },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_body' });
    }
    expect(registry.list()).toEqual(bots);
  });

  test('PUT and DELETE of an unknown bot → 404', async () => {
    for (const res of [await send('PUT', '/bots/ghost', valid), await send('DELETE', '/bots/ghost')]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'unknown_bot' });
    }
  });

  test('the 51st bot → 409 bot_limit', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `b${i}`, name: `B${i}`, instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] }));
    await build(0, many);
    const res = await post('/bots', valid);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'bot_limit' });
  });

  test('editing or deleting a bot with a turn running → 409 bot_busy and the bot is untouched', async () => {
    await build(10);
    const { turnId } = (await (await post('/threads/dm-a/messages', { botId: 'a', text: 'long one' })).json()) as { turnId: string };

    for (const res of [await send('PUT', '/bots/a', valid), await send('DELETE', '/bots/a')]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'bot_busy' });
    }
    expect(registry.get('a')).toEqual(bots[0]);
    expect((await send('PUT', '/bots/b', valid)).status).toBe(200);

    await post(`/turns/${turnId}/cancel`, {});
    await harness.idle();
    expect((await send('DELETE', '/bots/a')).status).toBe(200);
  });

  test.each([
    ['POST', '/bots'],
    ['PUT', '/bots/a'],
    ['DELETE', '/bots/a'],
    ['GET', '/engines'],
    ['GET', '/mcp-servers'],
  ])('%s %s without a token → 401 and nothing changes', async (method, path) => {
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(valid) }),
    });
    expect(res.status).toBe(401);
    expect(registry.list()).toEqual(bots);
  });

  test('the preflight allows PUT and DELETE from the window', async () => {
    const res = await app.request('/bots/a', {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'DELETE' },
    });
    const allowed = res.headers.get('access-control-allow-methods') ?? '';
    expect(allowed).toContain('PUT');
    expect(allowed).toContain('DELETE');
  });
});

describe('internal tools of a bot', () => {
  const body = { name: 'Boss', instructions: '', model: 'fake/fast', mcpServers: [] };

  test('GET /internal-tools lists what a bot can be given', async () => {
    const res = await app.request('/internal-tools', { headers: auth });
    expect(await res.json()).toEqual({ tools: ['delegate', 'read_thread'] });
    expect((await app.request('/internal-tools')).status).toBe(401);
  });

  test('a bot is created and edited with internal tools; leaving them out means none', async () => {
    const created = await post('/bots', { ...body, internalTools: ['delegate'] });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { bot: BotConfig }).bot.internalTools).toEqual(['delegate']);
    const edited = await send('PUT', '/bots/boss', body);
    expect(((await edited.json()) as { bot: BotConfig }).bot.internalTools).toEqual([]);
  });

  test.each([[['fly']], [['delegate', 'delegate']], ['delegate'], [[{}]]])('internalTools %j → 400 naming the field', async (internalTools) => {
    const res = await post('/bots', { ...body, internalTools });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/invalid_(bot|body)/) });
  });
});

describe('engines and MCP servers', () => {
  test('GET /engines reports each driver; one whose probe throws counts as not installed', async () => {
    const res = await app.request('/engines', { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      engines: [
        { id: 'fake', installed: true, loggedIn: true, models: ['fast', 'careful'] },
        { id: 'missing', installed: false, loggedIn: false, models: [] },
        { id: 'broken', installed: false, loggedIn: false, models: [] },
      ],
    });
  });

  test('GET /engines twice in a row probes each driver once', async () => {
    await Promise.all([app.request('/engines', { headers: auth }), app.request('/engines', { headers: auth })]);
    await app.request('/engines', { headers: auth });
    expect(probes).toBe(1);
  });

  test('GET /mcp-servers lists name and description and never the command, arguments or paths', async () => {
    const res = await app.request('/mcp-servers', { headers: auth });
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ servers: [{ name: 'notes', description: { pt: 'Notas', en: 'Notes' } }] });
    expect(text).not.toContain('secret');
  });
});

describe('review fixes: races and missing engines', () => {
  test('a delete racing a message that is being accepted is refused', async () => {
    // The message is accepted but its turn is not registered yet: not awaited on purpose.
    const sending = harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hi' });
    const deleted = await app.request('/bots/a', { method: 'DELETE', headers: auth });
    await sending;
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toEqual({ error: 'bot_busy' });
    expect(registry.get('a')).not.toBeNull();
  });

  test('a message to a bot whose engine is gone → 409 engine_unavailable, not unknown_bot', async () => {
    await build(0, [{ id: 'old', name: 'Old', instructions: '', model: 'gone/model', mcpServers: [], internalTools: [] }]);
    const res = await post('/threads/dm-old/messages', { botId: 'old', text: 'hi' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'engine_unavailable' });
  });
});

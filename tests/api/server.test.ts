import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createApp } from '../../src/api/server.ts';
import { EventBus } from '../../src/core/bus.ts';
import type { CanonicalEvent } from '../../src/core/events.ts';
import { ThreadStore } from '../../src/core/store.ts';
import { FakeDriver } from '../../src/drivers/fake.ts';
import { fixedBots, Harness, type BotConfig } from '../../src/harness/harness.ts';

const TOKEN = 'test-token';
const ORIGIN = 'http://localhost:5173';
const auth = { Authorization: `Bearer ${TOKEN}` };

const bots: Omit<BotConfig, 'mcpServers'>[] = [
  { id: 'a', name: 'Bot A', instructions: '', model: 'fake/fast' },
  { id: 'b', name: 'Bot B', instructions: '', model: 'fake/careful' },
];

let root: string;
let bus: EventBus;
let harness: Harness;
let app: ReturnType<typeof createApp>;

function build(delayMs = 0) {
  bus = new EventBus();
  harness = new Harness({
    bus,
    store: new ThreadStore(root),
    drivers: {
      fake: new FakeDriver({
        delayMs,
        replies: [{ match: '^long', chunks: Array.from({ length: 30 }, (_, i) => `w${i} `) }],
      }),
    },
    bots: fixedBots(bots),
  });
  app = createApp({ harness, bus, token: TOKEN, allowedOrigins: [ORIGIN] });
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
  build();
});

afterEach(async () => {
  await harness.idle();
  await rm(root, { recursive: true, force: true });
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
    expect(await res.json()).toEqual({ bots: bots.map((bot) => ({ ...bot, mcpServers: [] })) });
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
    build(10);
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
    build(10);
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

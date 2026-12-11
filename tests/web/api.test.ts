import { describe, expect, test, vi } from 'vitest';
import { ApiError, createApi, parseSseChunk } from '../../web/src/api.ts';

const cfg = { apiBase: 'http://127.0.0.1:9999', token: 'secret' };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('parseSseChunk', () => {
  test('splits complete events and returns the rest', () => {
    expect(parseSseChunk('data: {"a":1}\n\ndata: {"b"')).toEqual({ events: [{ a: 1 }], rest: 'data: {"b"' });
  });

  test('several events in one chunk come out in order', () => {
    expect(parseSseChunk('data: {"a":1}\n\ndata: {"a":2}\n\n')).toEqual({ events: [{ a: 1 }, { a: 2 }], rest: '' });
  });

  test('ignores ping comments and blank frames', () => {
    expect(parseSseChunk(': connected\n\n: ping\n\n\n\ndata: {"a":1}\n\n')).toEqual({ events: [{ a: 1 }], rest: '' });
  });

  test('ignores data that is not JSON', () => {
    expect(parseSseChunk('data: not json\n\ndata: {"a":1}\n\n')).toEqual({ events: [{ a: 1 }], rest: '' });
  });

  test('an empty buffer yields nothing', () => {
    expect(parseSseChunk('')).toEqual({ events: [], rest: '' });
  });

  test('feeding the rest back with the next chunk completes the event', () => {
    const first = parseSseChunk('data: {"text":"he');
    const second = parseSseChunk(first.rest + 'llo"}\n\n');
    expect(second).toEqual({ events: [{ text: 'hello' }], rest: '' });
  });
});

describe('createApi', () => {
  test('send posts JSON with the bearer token', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(202, { turnId: 't1' }));
    const api = createApi(cfg, fetchMock as unknown as typeof fetch);

    expect(await api.send('dm-a', 'a', 'hello')).toEqual({ turnId: 't1' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9999/threads/dm-a/messages');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
    expect(JSON.parse(init.body as string)).toEqual({ botId: 'a', text: 'hello' });
  });

  test('send with 409 rejects with the error code from the core', async () => {
    const api = createApi(cfg, (async () => jsonResponse(409, { error: 'turn_active' })) as typeof fetch);
    const error = await api.send('dm-a', 'a', 'hello').catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'turn_active', status: 409 });
  });

  test('a network failure rejects with code network', async () => {
    const api = createApi(cfg, (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    await expect(api.listBots()).rejects.toMatchObject({ code: 'network' });
  });

  test('an error response that is not JSON rejects with code internal', async () => {
    const api = createApi(cfg, (async () => new Response('<html>', { status: 500 })) as typeof fetch);
    await expect(api.listBots()).rejects.toMatchObject({ code: 'internal', status: 500 });
  });

  test('history encodes the thread id in the path', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { events: [] }));
    const api = createApi(cfg, fetchMock as unknown as typeof fetch);
    await api.history('dm-a');
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('http://127.0.0.1:9999/threads/dm-a/events');
  });

  test('cancel returns the cancelled flag', async () => {
    const api = createApi(cfg, (async () => jsonResponse(200, { cancelled: true })) as typeof fetch);
    expect(await api.cancel('t1')).toBe(true);
  });

  test('subscribe reports connected, delivers events, then reconnects when the stream ends', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let calls = 0;
    const fetchMock = (async () => {
      calls += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': connected\n\n'));
          controller.enqueue(encoder.encode(`data: {"id":"e${calls}","type":"turn.completed"}\n\n`));
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const events: unknown[] = [];
    const statuses: string[] = [];

    const stop = createApi(cfg, fetchMock).subscribe(
      (e) => events.push(e),
      (s) => statuses.push(s),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses).toEqual(['connected', 'reconnecting']);
    expect(events).toEqual([{ id: 'e1', type: 'turn.completed' }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    expect(statuses.slice(0, 3)).toEqual(['connected', 'reconnecting', 'connected']);

    stop();
    const callsAfterStop = calls;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(callsAfterStop);
    vi.useRealTimers();
  });

  test('subscribe keeps retrying, waiting longer each time, while the core is unreachable', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = (async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    }) as typeof fetch;

    const stop = createApi(cfg, fetchMock).subscribe(() => {}, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);

    stop();
    vi.useRealTimers();
  });
});

describe('createApi: bots, engines and MCP servers', () => {
  const input = { name: 'Helper', instructions: 'help', model: 'fake/fast', mcpServers: ['notes'], internalTools: [] };
  const bot = { id: 'helper', ...input };

  function recording(status: number, body: unknown) {
    const fetchMock = vi.fn(async () => jsonResponse(status, body));
    const api = createApi(cfg, fetchMock as unknown as typeof fetch);
    const call = () => fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return { api, call };
  }

  test('createBot posts the bot and returns the one the core created', async () => {
    const { api, call } = recording(201, { bot });
    expect(await api.createBot(input)).toEqual(bot);
    const [url, init] = call();
    expect(url).toBe('http://127.0.0.1:9999/bots');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(input);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
  });

  test('updateBot puts to the bot, with the id escaped', async () => {
    const { api, call } = recording(200, { bot });
    expect(await api.updateBot('a/b', input)).toEqual(bot);
    const [url, init] = call();
    expect(url).toBe('http://127.0.0.1:9999/bots/a%2Fb');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  test('deleteBot sends DELETE', async () => {
    const { api, call } = recording(200, { deleted: true });
    await api.deleteBot('helper');
    const [url, init] = call();
    expect(url).toBe('http://127.0.0.1:9999/bots/helper');
    expect(init.method).toBe('DELETE');
  });

  test('listEngines and listMcpServers return the lists', async () => {
    const engines = [{ id: 'fake', installed: true, loggedIn: true, models: ['fast'] }];
    const servers = [{ name: 'notes', description: { pt: 'Notas', en: 'Notes' } }];
    expect(await recording(200, { engines }).api.listEngines()).toEqual(engines);
    expect(await recording(200, { servers }).api.listMcpServers()).toEqual(servers);
  });

  test('an invalid bot rejects with the field the core pointed at', async () => {
    const { api } = recording(400, { error: 'invalid_bot', field: 'name' });
    const error = await api.createBot(input).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'invalid_bot', status: 400, field: 'name' });
  });

  test('other errors carry no field', async () => {
    const { api } = recording(409, { error: 'bot_busy' });
    expect(await api.deleteBot('a').catch((e) => e)).toMatchObject({ code: 'bot_busy', field: null });
  });
});

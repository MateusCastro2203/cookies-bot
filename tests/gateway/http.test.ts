import { Hono } from 'hono';
import { beforeEach, describe, expect, test } from 'vitest';
import type { ToolOutcome, ToolSpec } from '../../src/gateway/gateway.ts';
import { mountGateway } from '../../src/gateway/http.ts';
import { TurnTokens, type TurnGrant } from '../../src/gateway/tokens.ts';

const grant: TurnGrant = { threadId: 'dm-a', turnId: 't1', botId: 'a', rootTurnId: 't1', depth: 0, signal: new AbortController().signal };
const echo: ToolSpec = { name: 'notes__read_note', description: 'reads', inputSchema: { type: 'object', properties: {} } };

let tokens: TurnTokens;
let token: string;
let app: Hono;
let listed: TurnGrant[];
let called: { grant: TurnGrant; name: string; args: unknown; signal: AbortSignal }[];
let callImpl: (name: string, args: unknown, signal: AbortSignal) => Promise<ToolOutcome>;
let listImpl: () => Promise<ToolSpec[]>;

beforeEach(() => {
  tokens = new TurnTokens();
  token = tokens.issue(grant);
  listed = [];
  called = [];
  callImpl = async (name) => ({ text: `ran ${name}`, isError: false });
  listImpl = async () => [echo];
  app = new Hono();
  mountGateway(app, {
    tokens,
    keepAliveMs: 10,
    gateway: {
      async listTools(g) {
        listed.push(g);
        return listImpl();
      },
      async callTool(g, name, args, signal) {
        called.push({ grant: g, name, args, signal });
        return callImpl(name, args, signal);
      },
    },
  });
});

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return app.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** The JSON-RPC message carried by the last `message` event of an SSE body. */
function lastMessage(sse: string): unknown {
  const events = sse.split('\n\n').filter((block) => block.startsWith('event: message\n'));
  return JSON.parse(events.at(-1)!.split('\n')[1]!.slice('data: '.length));
}

describe('who may talk to the gateway', () => {
  test.each([
    ['no token', {} as Record<string, string>],
    ['a made-up token', { Authorization: 'Bearer nope' }],
    ['a token without Bearer', { Authorization: 'x' }],
  ])('%s → 401 and nothing runs', async (_name, headers) => {
    const res = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(res.status).toBe(401);
    expect(listed).toEqual([]);
  });

  test('a token whose turn is over → 401', async () => {
    tokens.revoke(token);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'notes__read_note' } })).status).toBe(401);
    expect(called).toEqual([]);
  });

  test('a request sent by a web page (it carries Origin) → 403, even with a good token', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes__read_note' } }, { Origin: 'http://localhost:5173' });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(called).toEqual([]);
  });

  test.each(['GET', 'DELETE', 'PUT', 'OPTIONS'])('%s → 405', async (method) => {
    const res = await app.request('/mcp', { method, headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});

describe('the sequence the claude CLI sends', () => {
  test('discover → initialize → initialized → tools/list → tools/call', async () => {
    const discover = await rpc({ jsonrpc: '2.0', id: 'server-discover-probe-1', method: 'server/discover' }, { 'mcp-protocol-version': '2026-07-28' });
    expect(discover.status).toBe(200);
    expect(await discover.json()).toEqual({ jsonrpc: '2.0', id: 'server-discover-probe-1', error: { code: -32601, message: 'method not found' } });

    const initialize = await rpc({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.341' } },
    });
    expect(initialize.headers.get('content-type')).toContain('application/json');
    expect(await initialize.json()).toEqual({
      jsonrpc: '2.0',
      id: 0,
      result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cookies', version: expect.any(String) } },
    });

    const initialized = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(initialized.status).toBe(202);
    expect(await initialized.text()).toBe('');

    const list = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(await list.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [echo] } });
    expect(listed).toEqual([grant]);

    const call = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'notes__read_note', arguments: { name: 'segunda.md' }, _meta: { 'claudecode/toolUseId': 'toolu_1', progressToken: 3 } },
    });
    expect(call.status).toBe(200);
    expect(call.headers.get('content-type')).toContain('text/event-stream');
    expect(lastMessage(await call.text())).toEqual({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'ran notes__read_note' }] } });
    expect(called).toHaveLength(1);
    expect(called[0]).toMatchObject({ grant, name: 'notes__read_note', args: { name: 'segunda.md' } });
  });

  test('ping answers; a tool error is flagged', async () => {
    expect(await (await rpc({ jsonrpc: '2.0', id: 5, method: 'ping' })).json()).toEqual({ jsonrpc: '2.0', id: 5, result: {} });
    callImpl = async () => ({ text: 'unknown tool', isError: true });
    const call = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'x' } });
    expect(lastMessage(await call.text())).toEqual({ jsonrpc: '2.0', id: 6, result: { content: [{ type: 'text', text: 'unknown tool' }], isError: true } });
    expect(called[0]!.args).toEqual({});
  });

  test('initialize without a version still gets one', async () => {
    const body = (await (await rpc({ jsonrpc: '2.0', id: 0, method: 'initialize' })).json()) as { result: { protocolVersion: string } };
    expect(body.result.protocolVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('bad requests', () => {
  test('a body that is not JSON → -32700', async () => {
    const res = await rpc('{nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  });

  test.each([[[{ jsonrpc: '2.0', id: 1, method: 'ping' }]], ['"text"'], ['null'], [{ id: 1 }], [{ id: 1, method: 7 }]])(
    'a body that is not one request (%j) → -32600',
    async (body) => {
      const res = await rpc(body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32600);
    },
  );

  test('a body over 1 MiB → 413 and nothing runs', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: { blob: 'x'.repeat(1_100_000) } } });
    expect(res.status).toBe(413);
    expect(called).toEqual([]);
  });

  test.each([[{ name: 'x', arguments: 'text' }], [{ name: 'x', arguments: [1] }], [{ name: 5 }], [{}], [null]])(
    'tools/call with params %j → -32602 and nothing runs',
    async (params) => {
      const res = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params });
      expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 9, error: { code: -32602, message: 'invalid params' } });
      expect(called).toEqual([]);
    },
  );

  test('a tools/list that breaks → -32603, not a crash', async () => {
    listImpl = async () => {
      throw new Error('registry gone');
    };
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } });
  });
});

describe('long and parallel calls', () => {
  test('a slow call sends keep-alive comments before the result', async () => {
    callImpl = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { text: 'late', isError: false };
    };
    const body = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } })).text();
    expect(body.indexOf(': keep-alive')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf(': keep-alive')).toBeLessThan(body.indexOf('event: message'));
    expect(lastMessage(body)).toMatchObject({ id: 1, result: { content: [{ text: 'late' }] } });
  });

  test('the client hanging up aborts the call', async () => {
    let aborted = false;
    callImpl = (_name, _args, signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => (aborted = true));
      });
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } });
    await res.body!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(aborted).toBe(true);
  });

  test('two calls at once with the same token each get their own answer', async () => {
    callImpl = async (name) => {
      await new Promise((resolve) => setTimeout(resolve, name === 'slow' ? 30 : 1));
      return { text: name, isError: false };
    };
    const [slow, fast] = await Promise.all([
      rpc({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'slow' } }),
      rpc({ jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'fast' } }),
    ]);
    expect(lastMessage(await slow.text())).toMatchObject({ id: 'a', result: { content: [{ text: 'slow' }] } });
    expect(lastMessage(await fast.text())).toMatchObject({ id: 'b', result: { content: [{ text: 'fast' }] } });
  });

  test('a call whose turn ends in the middle still delivers its answer', async () => {
    callImpl = async () => {
      tokens.revoke(token);
      return { text: 'done anyway', isError: false };
    };
    const body = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } })).text();
    expect(lastMessage(body)).toMatchObject({ result: { content: [{ text: 'done anyway' }] } });
  });
});

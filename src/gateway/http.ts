// The gateway's MCP endpoint: what an engine actually talks to.
//
// MCP over HTTP is JSON-RPC: the client POSTs one message and gets one answer.
// This is the server side written by hand, on purpose: only five methods are
// needed, and this way the token check, the per-bot filter and the streamed
// answer are all visible here.
//
// Measured on the claude CLI: it sends its token on every request, keeps no
// session, and cuts a tool call whose plain JSON answer takes more than 60 s.
// So every tools/call is answered as an event stream with a comment line now
// and then, which keeps the connection alive for as long as the tool needs.

import type { Context, Hono } from 'hono';
import type { Gateway } from './gateway.ts';
import type { TurnTokens } from './tokens.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_KEEP_ALIVE_MS = 15_000;
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'cookies', version: '0.1.0' };

type RpcId = string | number | null;
type GatewayDeps = {
  gateway: Pick<Gateway, 'listTools' | 'callTool'>;
  tokens: TurnTokens;
  keepAliveMs?: number;
};

const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: RpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Adds the `/mcp` route. Mount it before the window's own auth and CORS: this
 * route has its own rules. It accepts only a turn token, and never a browser.
 */
export function mountGateway(app: Hono, deps: GatewayDeps): void {
  const { gateway, tokens } = deps;
  const keepAliveMs = deps.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;

  app.all('/mcp', async (c: Context) => {
    if (c.req.method !== 'POST') {
      // Includes the GET an MCP client tries for a server-to-client stream: there is none.
      return c.json(rpcError(null, -32000, 'method not allowed'), 405, { Allow: 'POST' });
    }
    // An engine is a local process and sends no Origin. A web page always does.
    if (c.req.header('origin') !== undefined) return c.json({ error: 'forbidden' }, 403);

    const header = c.req.header('authorization') ?? '';
    const grant = header.startsWith('Bearer ') ? tokens.resolve(header.slice('Bearer '.length)) : null;
    if (!grant) return c.json({ error: 'unauthorized' }, 401);

    if (Number(c.req.header('content-length') ?? 0) > MAX_BODY_BYTES) return c.json({ error: 'too_large' }, 413);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return c.json({ error: 'too_large' }, 413);

    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return c.json(rpcError(null, -32700, 'parse error'), 400);
    }
    if (!isPlainObject(message) || typeof message.method !== 'string') {
      return c.json(rpcError(null, -32600, 'invalid request'), 400);
    }
    // A message without an id is a notification: nothing to answer.
    if (typeof message.id !== 'string' && typeof message.id !== 'number') return c.body(null, 202);

    const id = message.id;
    const params = isPlainObject(message.params) ? message.params : {};

    switch (message.method) {
      case 'initialize':
        return c.json(
          rpcResult(id, {
            protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : FALLBACK_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          }),
        );

      case 'ping':
        return c.json(rpcResult(id, {}));

      case 'tools/list':
        try {
          return c.json(rpcResult(id, { tools: await gateway.listTools(grant) }));
        } catch (error) {
          console.error('gateway: tools/list failed', error);
          return c.json(rpcError(id, -32603, 'internal error'));
        }

      case 'tools/call': {
        const args = params.arguments ?? {};
        if (typeof params.name !== 'string' || !isPlainObject(args)) return c.json(rpcError(id, -32602, 'invalid params'));
        const name = params.name;
        return streamCall(keepAliveMs, (signal) =>
          gateway.callTool(grant, name, args, signal).then((outcome) =>
            rpcResult(id, { content: [{ type: 'text', text: outcome.text }], ...(outcome.isError ? { isError: true } : {}) }),
          ),
        );
      }

      default:
        // Includes server/discover, which newer clients try first; they fall back to initialize.
        return c.json(rpcError(id, -32601, 'method not found'));
    }
  });
}

/**
 * Answers as an event stream: comment lines while `work` runs, then one
 * `message` event with its result. If the client goes away, `work` is told
 * through the signal, so a tool does not keep running for nobody.
 */
function streamCall(keepAliveMs: number, work: (signal: AbortSignal) => Promise<unknown>): Response {
  const encoder = new TextEncoder();
  const gone = new AbortController();
  let timer: ReturnType<typeof setInterval> | null = null;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (gone.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          // The stream was closed under us; the cancel below handles the rest.
        }
      };
      timer = setInterval(() => write(': keep-alive\n\n'), keepAliveMs);
      work(gone.signal)
        .catch(() => ({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } }))
        .then((response) => {
          if (timer !== null) clearInterval(timer);
          if (gone.signal.aborted) return;
          write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
          controller.close();
        });
    },
    cancel() {
      if (timer !== null) clearInterval(timer);
      gone.abort();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' },
  });
}

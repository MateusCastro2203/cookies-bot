// Connectors: the core as an MCP *client*.
//
// Each server in the catalog is a separate process that speaks MCP over its
// stdin and stdout. The core starts it the first time a bot needs it, keeps it
// running, and reuses it for every later turn. The official SDK does the
// protocol work here (version negotiation, request ids, pagination).

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServerEntry } from '../registry/mcp-catalog.ts';
import type { ConnectorPool, ToolOutcome, ToolSpec } from './gateway.ts';

const DEFAULT_START_TIMEOUT_MS = 10_000;
/** The gateway cuts a call much earlier; this only stops the SDK's own 60 s default from interfering. */
const CALL_TIMEOUT_MS = 15 * 60_000;
const MAX_TOOL_PAGES = 20;
const STDERR_LINE_MAX_CHARS = 500;

type Live = { client: Client; transport: StdioClientTransport };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class Connectors implements ConnectorPool {
  private readonly catalog: Record<string, McpServerEntry>;
  private readonly startTimeoutMs: number;
  /** One entry per server that is starting or running. */
  private readonly live = new Map<string, Promise<Live>>();
  private stopped = false;

  constructor(catalog: Record<string, McpServerEntry>, options: { startTimeoutMs?: number } = {}) {
    this.catalog = catalog;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  }

  async listTools(server: string): Promise<ToolSpec[]> {
    const { client } = await this.connect(server);
    const tools: ToolSpec[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: this.startTimeoutMs });
      for (const tool of result.tools) {
        tools.push({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema });
      }
      cursor = result.nextCursor;
      if (cursor === undefined) break;
    }
    return tools;
  }

  async callTool(server: string, tool: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    const { client } = await this.connect(server);
    const isObject = typeof args === 'object' && args !== null && !Array.isArray(args);
    const result = await client.callTool(
      { name: tool, arguments: isObject ? (args as Record<string, unknown>) : {} },
      undefined,
      { signal, timeout: CALL_TIMEOUT_MS },
    );
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .map((part: { type?: unknown; text?: unknown }) => (part.type === 'text' && typeof part.text === 'string' ? part.text : `[${String(part.type)}]`))
      .join('\n');
    return { text, isError: result.isError === true };
  }

  async recycle(server: string): Promise<void> {
    const pending = this.live.get(server);
    if (!pending) return;
    this.live.delete(server);
    const live = await pending.catch(() => null);
    if (live) await this.shutDown(live);
  }

  /** Stops every server process and waits until they are gone. */
  async stop(): Promise<void> {
    this.stopped = true;
    const starting = [...this.live.values()];
    this.live.clear();
    await Promise.all(
      starting.map(async (pending) => {
        const live = await pending.catch(() => null);
        if (live) await this.shutDown(live);
      }),
    );
  }

  /** The running server, started now if needed. A failed start is forgotten, so the next call tries again. */
  private connect(server: string): Promise<Live> {
    if (this.stopped) return Promise.reject(new Error('connectors are stopped'));
    if (!Object.hasOwn(this.catalog, server)) return Promise.reject(new Error(`unknown MCP server: ${server}`));

    const running = this.live.get(server);
    if (running) return running;

    const starting = this.start(server, this.catalog[server]!);
    this.live.set(server, starting);
    const forget = () => {
      if (this.live.get(server) === starting) this.live.delete(server);
    };
    starting.then((live) => {
      // The process went away on its own: the next call starts a new one.
      live.client.onclose = forget;
      if (live.transport.pid === null) forget();
    }, forget);
    return starting;
  }

  private async start(server: string, entry: McpServerEntry): Promise<Live> {
    // The SDK adds only a short list of harmless variables (PATH, HOME, ...) to `env`;
    // nothing else from the core's own environment reaches the server.
    const transport = new StdioClientTransport({ command: entry.command, args: entry.args, env: entry.env, stderr: 'pipe' });
    transport.stderr?.on('data', (chunk: Buffer) => {
      console.error(`mcp ${server}: ${chunk.toString('utf8').trimEnd().slice(0, STDERR_LINE_MAX_CHARS)}`);
    });
    const client = new Client({ name: 'cookies-bot', version: '0.1.0' });
    const live = { client, transport };
    try {
      await client.connect(transport, { timeout: this.startTimeoutMs });
    } catch (error) {
      await this.shutDown(live);
      throw error;
    }
    return live;
  }

  private async shutDown(live: Live): Promise<void> {
    const pid = live.transport.pid;
    // Asks nicely (closes stdin), then SIGTERM, then SIGKILL.
    await live.client.close().catch(() => {});
    await live.transport.close().catch(() => {});
    if (pid === null) return;
    for (let waited = 0; waited < 2_000 && isAlive(pid); waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
}

import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { CanonicalEvent } from '../../src/core/events.ts';
import { Gateway, type ConnectorPool, type InternalToolHandler, type ToolOutcome, type ToolSpec } from '../../src/gateway/gateway.ts';
import type { TurnGrant } from '../../src/gateway/tokens.ts';
import type { BotConfig, InternalTool } from '../../src/registry/registry.ts';

const spec = (name: string): ToolSpec => ({ name, description: `does ${name}`, inputSchema: { type: 'object', properties: {} } });
const grant = (botId = 'a'): TurnGrant => ({ threadId: 'dm-a', turnId: 't1', botId, rootTurnId: 't1', depth: 0, signal: new AbortController().signal });
const never = new AbortController().signal;

let bots: BotConfig[];
let events: CanonicalEvent[];
let serverTools: Record<string, ToolSpec[] | Error>;
let calls: { server: string; tool: string; args: unknown }[];
let callImpl: (server: string, tool: string, args: unknown, signal: AbortSignal) => Promise<ToolOutcome>;
let internalRuns: unknown[];
let listCalls: string[];
let recycled: string[];

function build(options: { connectorTimeoutMs?: number; warmTimeoutMs?: number; emit?: (e: CanonicalEvent) => Promise<void> } = {}) {
  const connectors: ConnectorPool = {
    async listTools(server) {
      listCalls.push(server);
      const tools = serverTools[server];
      if (tools === undefined || tools instanceof Error) throw tools ?? new Error('no such server');
      return tools;
    },
    async callTool(server, tool, args, signal) {
      calls.push({ server, tool, args });
      return callImpl(server, tool, args, signal);
    },
    async recycle(server) {
      recycled.push(server);
    },
  };
  const handler = (name: InternalTool): InternalToolHandler => ({
    spec: async (g) => ({ ...spec(name), description: `${name} for ${g.botId}` }),
    async run(g, args) {
      internalRuns.push({ name, botId: g.botId, args });
      return { text: `${name} done`, isError: false };
    },
  });
  return new Gateway({
    bots: { list: () => bots, get: (id) => bots.find((b) => b.id === id) ?? null },
    connectors,
    internal: { delegate: handler('delegate'), read_thread: handler('read_thread') },
    catalog: ['notes', 'files', 'broken'],
    emit: options.emit ?? (async (e) => void events.push(e)),
    connectorTimeoutMs: options.connectorTimeoutMs,
    warmTimeoutMs: options.warmTimeoutMs,
  });
}

const bot = (change: Partial<BotConfig> = {}): BotConfig => ({
  id: 'a',
  name: 'A',
  instructions: '',
  model: 'eng/m',
  mcpServers: ['notes'],
  internalTools: [],
  ...change,
});

beforeEach(() => {
  bots = [bot()];
  events = [];
  calls = [];
  internalRuns = [];
  listCalls = [];
  recycled = [];
  serverTools = { notes: [spec('list_notes'), spec('read_note')], files: [spec('read')], broken: new Error('spawn ENOENT') };
  callImpl = async (_server, tool) => ({ text: `${tool} result`, isError: false });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('Gateway.listTools', () => {
  test('lists the tools of the bot servers, named server__tool, with description and schema passed through', async () => {
    const tools = await build().listTools(grant());
    expect(tools.map((t) => t.name)).toEqual(['notes__list_notes', 'notes__read_note']);
    expect(tools[0]).toEqual({ ...spec('list_notes'), name: 'notes__list_notes' });
    expect(events).toEqual([]);
  });

  test('a bot with two connectors gets the tools of both, plus its internal tools', async () => {
    bots = [bot({ mcpServers: ['notes', 'files'], internalTools: ['delegate'] })];
    const tools = await build().listTools(grant());
    expect(tools.map((t) => t.name)).toEqual(['notes__list_notes', 'notes__read_note', 'files__read', 'delegate']);
    expect(tools.at(-1)!.description).toBe('delegate for a');
  });

  test('the bot is read again on every call: a connector added by an edit shows up next time', async () => {
    const gateway = build();
    bots = [bot({ mcpServers: [] })];
    expect(await gateway.listTools(grant())).toEqual([]);
    bots = [bot({ mcpServers: ['notes'] })];
    expect(await gateway.listTools(grant())).toHaveLength(2);
  });

  test('a server the bot names but the catalog no longer has is reported in the conversation, not dropped in silence', async () => {
    bots = [bot({ mcpServers: ['vanished', 'constructor', 'notes'] })];
    serverTools.vanished = [spec('x')];
    expect((await build().listTools(grant())).map((t) => t.name)).toEqual(['notes__list_notes', 'notes__read_note']);
    const requested = events.filter((e) => e.type === 'tool.requested').map((e) => e.type === 'tool.requested' && e.data.name);
    expect(requested).toEqual(['vanished · connect', 'constructor · connect']);
    expect(events.filter((e) => e.type === 'tool.result').map((e) => e.type === 'tool.result' && [e.data.ok, e.data.preview])).toEqual([
      [false, 'not in the catalog'],
      [false, 'not in the catalog'],
    ]);
  });

  test('listing marks the grant: the harness can tell the engine reached the gateway', async () => {
    const g = grant();
    expect(g.reached).toBeUndefined();
    await build().listTools(g);
    expect(g.reached).toBe(true);
  });

  test('a connector that fails to load is left out, the others stay, and the failure is recorded in the conversation', async () => {
    bots = [bot({ mcpServers: ['broken', 'notes'] })];
    const tools = await build().listTools(grant());

    expect(tools.map((t) => t.name)).toEqual(['notes__list_notes', 'notes__read_note']);
    expect(events.map((e) => e.type)).toEqual(['tool.requested', 'tool.result']);
    const [requested, result] = events as [CanonicalEvent, CanonicalEvent];
    expect(requested).toMatchObject({ threadId: 'dm-a', turnId: 't1', botId: 'a', data: { name: 'broken · connect' } });
    expect(result).toMatchObject({ turnId: 't1', data: { ok: false, preview: 'spawn ENOENT' } });
    expect(requested.type === 'tool.requested' && result.type === 'tool.result' && requested.data.toolId === result.data.toolId).toBe(true);
  });

  test('tools whose exposed name would be invalid or repeated are left out', async () => {
    serverTools.notes = [spec('ok'), spec('has space'), spec('x'.repeat(60)), spec('ok'), spec('')];
    expect((await build().listTools(grant())).map((t) => t.name)).toEqual(['notes__ok']);
  });

  test('an unknown bot sees nothing', async () => {
    expect(await build().listTools(grant('ghost'))).toEqual([]);
  });
});

describe('Gateway.callTool', () => {
  test('runs a connector tool and records the request and the result with the same toolId and the turn context', async () => {
    const outcome = await build().callTool(grant(), 'notes__read_note', { name: 'segunda.md' }, never);

    expect(outcome).toEqual({ text: 'read_note result', isError: false });
    expect(calls).toEqual([{ server: 'notes', tool: 'read_note', args: { name: 'segunda.md' } }]);
    expect(events).toHaveLength(2);
    const [requested, result] = events as [CanonicalEvent, CanonicalEvent];
    expect(requested).toMatchObject({
      type: 'tool.requested',
      threadId: 'dm-a',
      turnId: 't1',
      botId: 'a',
      data: { name: 'notes · read_note', input: '{"name":"segunda.md"}' },
    });
    expect(result).toMatchObject({ type: 'tool.result', turnId: 't1', data: { ok: true, preview: 'read_note result' } });
    expect(requested.type === 'tool.requested' && result.type === 'tool.result' && requested.data.toolId === result.data.toolId).toBe(true);
  });

  test('the request is recorded before the tool runs', async () => {
    callImpl = async () => {
      expect(events.map((e) => e.type)).toEqual(['tool.requested']);
      return { text: 'ok', isError: false };
    };
    await build().callTool(grant(), 'notes__read_note', {}, never);
    expect(events).toHaveLength(2);
  });

  test('runs an internal tool the bot has', async () => {
    bots = [bot({ internalTools: ['delegate'] })];
    const outcome = await build().callTool(grant(), 'delegate', { bot: 'b', task: 'x' }, never);
    expect(outcome).toEqual({ text: 'delegate done', isError: false });
    expect(internalRuns).toEqual([{ name: 'delegate', botId: 'a', args: { bot: 'b', task: 'x' } }]);
    expect(events[0]).toMatchObject({ data: { name: 'delegate' } });
  });

  test.each([
    ['a server the bot does not have', 'files__read'],
    ['a server that left the catalog', 'vanished__x'],
    ['an internal tool the bot does not have', 'delegate'],
    ['a tool with no server part', 'read_note'],
    ['an empty tool part', 'notes__'],
    ['an inherited object key', 'constructor'],
    ['an empty name', ''],
  ])('%s is refused without running anything and without events', async (_name, tool) => {
    serverTools.vanished = [spec('x')];
    const outcome = await build().callTool(grant(), tool, {}, never);
    expect(outcome).toEqual({ text: 'unknown tool', isError: true });
    expect(calls).toEqual([]);
    expect(internalRuns).toEqual([]);
    expect(events).toEqual([]);
  });

  test('a bot deleted in the middle of its turn can no longer call anything', async () => {
    const gateway = build();
    bots = [];
    expect(await gateway.callTool(grant(), 'notes__read_note', {}, never)).toEqual({ text: 'unknown tool', isError: true });
  });

  test('a tool that reports an error is recorded as failed', async () => {
    callImpl = async () => ({ text: 'note not found', isError: true });
    expect(await build().callTool(grant(), 'notes__read_note', {}, never)).toEqual({ text: 'note not found', isError: true });
    expect(events[1]).toMatchObject({ data: { ok: false, preview: 'note not found' } });
  });

  test('a connector that throws becomes an error result, never an exception', async () => {
    callImpl = async () => {
      throw new Error('server died');
    };
    expect(await build().callTool(grant(), 'notes__read_note', {}, never)).toEqual({ text: 'server died', isError: true });
    expect(events[1]).toMatchObject({ data: { ok: false, preview: 'server died' } });
  });

  test('a connector that never answers is given up on after the time limit', async () => {
    let aborted = false;
    callImpl = (_s, _t, _a, signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => (aborted = true));
      });
    const outcome = await build({ connectorTimeoutMs: 20 }).callTool(grant(), 'notes__read_note', {}, never);
    expect(outcome).toEqual({ text: 'the tool did not answer in time', isError: true });
    expect(aborted).toBe(true);
    expect(events[1]).toMatchObject({ data: { ok: false } });
    // A server that stopped answering is thrown away, so the next call starts a fresh one.
    expect(recycled).toEqual(['notes']);
  });

  test('aborting the call from outside ends it as an error and tells the connector', async () => {
    const controller = new AbortController();
    let aborted = false;
    callImpl = (_s, _t, _a, signal) =>
      new Promise(() => {
        signal.addEventListener('abort', () => (aborted = true));
      });
    const pending = build().callTool(grant(), 'notes__read_note', {}, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect(await pending).toEqual({ text: 'the call was cancelled', isError: true });
    expect(aborted).toBe(true);
    expect(recycled).toEqual([]);
  });

  test('long input, long previews and huge results are cut to size', async () => {
    callImpl = async () => ({ text: 'y'.repeat(150_000), isError: false });
    const outcome = await build().callTool(grant(), 'notes__read_note', { name: 'x'.repeat(5_000) }, never);
    expect(outcome.text.length).toBe(100_000);
    const [requested, result] = events as [CanonicalEvent, CanonicalEvent];
    expect(requested.type === 'tool.requested' && requested.data.input.length).toBe(2_000);
    expect(result.type === 'tool.result' && result.data.preview.length).toBe(500);
  });

  test('arguments that cannot be turned into JSON do not break the call', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const outcome = await build().callTool(grant(), 'notes__read_note', circular, never);
    expect(outcome.isError).toBe(false);
  });

  test('when the request cannot be recorded the tool does not run', async () => {
    const gateway = build({
      emit: async () => {
        throw new Error('disk full');
      },
    });
    expect(await gateway.callTool(grant(), 'notes__read_note', {}, never)).toMatchObject({ isError: true });
    expect(calls).toEqual([]);
  });

  test('two calls at once keep their own ids and results', async () => {
    callImpl = async (_s, tool) => {
      await new Promise((resolve) => setTimeout(resolve, tool === 'list_notes' ? 15 : 1));
      return { text: tool, isError: false };
    };
    const gateway = build();
    const [first, second] = await Promise.all([
      gateway.callTool(grant(), 'notes__list_notes', {}, never),
      gateway.callTool(grant(), 'notes__read_note', {}, never),
    ]);
    expect([first.text, second.text]).toEqual(['list_notes', 'read_note']);
    const ids = events.filter((e) => e.type === 'tool.requested').map((e) => e.type === 'tool.requested' && e.data.toolId);
    expect(new Set(ids).size).toBe(2);
    for (const e of events) {
      if (e.type !== 'tool.result') continue;
      const requested = events.find((r) => r.type === 'tool.requested' && r.data.toolId === e.data.toolId);
      expect(requested?.type === 'tool.requested' && requested.data.name.endsWith(e.data.preview)).toBe(true);
    }
  });
});

describe('Gateway.warm', () => {
  test('starts every connector of the bot ahead of the engine, without recording anything', async () => {
    bots = [bot({ mcpServers: ['notes', 'files', 'broken', 'vanished'] })];
    await build().warm(grant());
    expect(listCalls.sort()).toEqual(['broken', 'files', 'notes']);
    expect(events).toEqual([]);
  });

  test('a connector that never answers does not hold the turn for long', async () => {
    serverTools.notes = [];
    const gateway = build({ warmTimeoutMs: 20 });
    const slow = gateway as unknown as { connectors: ConnectorPool };
    slow.connectors.listTools = () => new Promise(() => {});
    const started = Date.now();
    await gateway.warm(grant());
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('an unknown bot is nothing to warm', async () => {
    await build().warm(grant('ghost'));
    expect(listCalls).toEqual([]);
  });
});

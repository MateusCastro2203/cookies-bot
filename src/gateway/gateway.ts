// The gateway: every tool call of every bot passes through here.
//
// To an engine it is one MCP server. Behind it are the real MCP servers from
// the catalog (the "connectors") and the core's own tools. Because the call
// passes through the core, the core can decide what each bot sees, record
// what was asked and what came back, and (stage 7) hold a call for approval.
//
// This file has no HTTP in it: `http.ts` turns MCP requests into these calls.

import { randomUUID } from 'node:crypto';
import {
  makeEvent,
  TOOL_INPUT_MAX_CHARS,
  TOOL_PREVIEW_MAX_CHARS,
  type CanonicalEvent,
  type EventContext,
} from '../core/events.ts';
import { INTERNAL_TOOLS, type BotSource, type InternalTool } from '../registry/registry.ts';
import type { TurnGrant } from './tokens.ts';

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ToolOutcome = { text: string; isError: boolean };

/** The MCP servers behind the gateway. */
export type ConnectorPool = {
  listTools(server: string): Promise<ToolSpec[]>;
  callTool(server: string, tool: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
  /** Throws a server away, so the next call starts a new one. For a server that stopped answering. */
  recycle?(server: string): Promise<void>;
};

export type InternalToolHandler = {
  /** Built per turn: a description may depend on who is asking. */
  spec(grant: TurnGrant): Promise<ToolSpec>;
  run(grant: TurnGrant, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
};

/** Longest text handed back to the model from one call. */
const RESULT_MAX_CHARS = 100_000;
const DEFAULT_CONNECTOR_TIMEOUT_MS = 60_000;
/** Longest a turn waits for its connectors to start before the engine is launched anyway. */
const DEFAULT_WARM_TIMEOUT_MS = 12_000;
/** What an engine accepts as a tool name. */
const EXPOSED_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SEPARATOR = '__';

const UNKNOWN_TOOL: ToolOutcome = { text: 'unknown tool', isError: true };

type GatewayDeps = {
  bots: BotSource;
  connectors: ConnectorPool;
  internal: Record<InternalTool, InternalToolHandler>;
  /** Names of the servers in the catalog. */
  catalog: string[];
  /** Persists and publishes an event (the harness's emit). */
  emit(event: CanonicalEvent): Promise<void>;
  connectorTimeoutMs?: number;
  warmTimeoutMs?: number;
};

type ResolvedTool = { display: string; run(args: unknown, signal: AbortSignal): Promise<ToolOutcome> };

/**
 * Runs `work` until it answers, the caller gives up (`signal`) or the time
 * limit passes, whichever comes first. `work` gets its own signal, aborted in
 * the last two cases, so it can stop what it started.
 */
function limited(
  signal: AbortSignal,
  timeoutMs: number | null,
  work: (inner: AbortSignal) => Promise<ToolOutcome>,
  onTimeout: () => void = () => {},
): Promise<ToolOutcome> {
  return new Promise((resolve) => {
    const inner = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: ToolOutcome, abort: boolean) => {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (abort) inner.abort();
      resolve(outcome);
    };
    const onAbort = () => finish({ text: 'the call was cancelled', isError: true }, true);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        finish({ text: 'the tool did not answer in time', isError: true }, true);
        onTimeout();
      }, timeoutMs);
    }
    Promise.resolve()
      .then(() => work(inner.signal))
      .then(
        (outcome) => finish(outcome, false),
        (error: unknown) => finish({ text: messageOf(error), isError: true }, false),
      );
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Gateway {
  private readonly bots: BotSource;
  private readonly connectors: ConnectorPool;
  private readonly internal: Record<InternalTool, InternalToolHandler>;
  private readonly catalog: ReadonlySet<string>;
  private readonly emit: (event: CanonicalEvent) => Promise<void>;
  private readonly connectorTimeoutMs: number;
  private readonly warmTimeoutMs: number;

  constructor(deps: GatewayDeps) {
    this.bots = deps.bots;
    this.connectors = deps.connectors;
    this.internal = deps.internal;
    this.catalog = new Set(deps.catalog);
    this.emit = deps.emit;
    this.connectorTimeoutMs = deps.connectorTimeoutMs ?? DEFAULT_CONNECTOR_TIMEOUT_MS;
    this.warmTimeoutMs = deps.warmTimeoutMs ?? DEFAULT_WARM_TIMEOUT_MS;
  }

  /**
   * What this turn's bot may use, read from its configuration right now. An
   * engine asks for this as soon as it starts, so this is also the moment the
   * bot's connectors are loaded.
   */
  async listTools(grant: TurnGrant): Promise<ToolSpec[]> {
    grant.reached = true;
    const bot = this.bots.get(grant.botId);
    if (!bot) return [];

    // A server the bot still names but the catalog lost is a connector that did not load.
    for (const server of bot.mcpServers) {
      if (!this.catalog.has(server)) await this.recordConnectFailure(grant, server, 'not in the catalog');
    }

    const tools: ToolSpec[] = [];
    const taken = new Set<string>();
    const servers = bot.mcpServers.filter((server) => this.catalog.has(server));
    const listed = await Promise.all(
      servers.map((server) =>
        this.connectors.listTools(server).then(
          (specs) => ({ server, specs, error: null }),
          (error: unknown) => ({ server, specs: [] as ToolSpec[], error: messageOf(error) }),
        ),
      ),
    );

    for (const { server, specs, error } of listed) {
      if (error !== null) {
        // A configured connector must never be missing in silence.
        console.error(`gateway: connector ${server} could not be loaded: ${error}`);
        await this.recordConnectFailure(grant, server, error);
        continue;
      }
      for (const spec of specs) {
        const name = `${server}${SEPARATOR}${spec.name}`;
        if (spec.name === '' || !EXPOSED_NAME_RE.test(name) || taken.has(name)) {
          console.error(`gateway: tool ${JSON.stringify(spec.name)} of ${server} is left out (invalid or repeated name)`);
          continue;
        }
        taken.add(name);
        tools.push({ name, description: spec.description, inputSchema: spec.inputSchema });
      }
    }

    for (const tool of bot.internalTools) {
      if (!Object.hasOwn(this.internal, tool) || taken.has(tool)) continue;
      taken.add(tool);
      tools.push({ ...(await this.internal[tool].spec(grant)), name: tool });
    }
    return tools;
  }

  /**
   * Starts the bot's connectors before its engine is launched, so the engine's
   * first question ("which tools are there?") is answered at once. Records
   * nothing and never throws: a connector that fails is reported by listTools.
   */
  async warm(grant: TurnGrant): Promise<void> {
    const bot = this.bots.get(grant.botId);
    if (!bot) return;
    const servers = bot.mcpServers.filter((server) => this.catalog.has(server));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(servers.map((server) => this.connectors.listTools(server).catch(() => {}))),
      new Promise((resolve) => (timer = setTimeout(resolve, this.warmTimeoutMs))),
    ]);
    clearTimeout(timer);
  }

  /** Runs one tool for this turn's bot. Never throws: every failure is an error result the model can read. */
  async callTool(grant: TurnGrant, name: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome> {
    grant.reached = true;
    const target = this.resolve(grant, name);
    if (target === null) return UNKNOWN_TOOL;

    const ctx: EventContext = { threadId: grant.threadId, turnId: grant.turnId, botId: grant.botId };
    const toolId = randomUUID();
    let input = '{}';
    try {
      input = (JSON.stringify(args ?? {}) ?? '{}').slice(0, TOOL_INPUT_MAX_CHARS);
    } catch {
      // Arguments that cannot be shown are still passed to the tool as they came.
    }

    try {
      await this.emit(makeEvent('tool.requested', ctx, { toolId, name: target.display, input }));
    } catch (error) {
      // What is not recorded does not run.
      return { text: `the call could not be recorded: ${messageOf(error)}`, isError: true };
    }

    let outcome: ToolOutcome;
    try {
      outcome = await target.run(args, signal);
    } catch (error) {
      outcome = { text: messageOf(error), isError: true };
    }
    outcome = { text: String(outcome.text ?? '').slice(0, RESULT_MAX_CHARS), isError: outcome.isError === true };

    try {
      await this.emit(
        makeEvent('tool.result', ctx, { toolId, ok: !outcome.isError, preview: outcome.text.slice(0, TOOL_PREVIEW_MAX_CHARS) }),
      );
    } catch (error) {
      console.error('gateway: could not record a tool result', error);
    }
    return outcome;
  }

  /** Finds the tool behind an exposed name, only if this turn's bot is allowed to use it. */
  private resolve(grant: TurnGrant, name: string): ResolvedTool | null {
    const bot = this.bots.get(grant.botId);
    if (!bot || typeof name !== 'string') return null;

    if ((INTERNAL_TOOLS as readonly string[]).includes(name)) {
      const tool = name as InternalTool;
      if (!bot.internalTools.includes(tool)) return null;
      // No time limit here: an internal tool such as delegate sets its own.
      return { display: tool, run: (args, signal) => limited(signal, null, (inner) => this.internal[tool].run(grant, args, inner)) };
    }

    const cut = name.indexOf(SEPARATOR);
    if (cut <= 0) return null;
    const server = name.slice(0, cut);
    const tool = name.slice(cut + SEPARATOR.length);
    if (tool === '' || !bot.mcpServers.includes(server) || !this.catalog.has(server)) return null;
    return {
      display: `${server} · ${tool}`,
      run: (args, signal) =>
        limited(
          signal,
          this.connectorTimeoutMs,
          (inner) => this.connectors.callTool(server, tool, args, inner),
          // A server that stopped answering would cost every later call the full wait.
          () => void this.connectors.recycle?.(server).catch(() => {}),
        ),
    };
  }

  private async recordConnectFailure(grant: TurnGrant, server: string, error: string): Promise<void> {
    const ctx: EventContext = { threadId: grant.threadId, turnId: grant.turnId, botId: grant.botId };
    const toolId = randomUUID();
    try {
      await this.emit(makeEvent('tool.requested', ctx, { toolId, name: `${server} · connect`, input: '{}' }));
      await this.emit(makeEvent('tool.result', ctx, { toolId, ok: false, preview: error.slice(0, TOOL_PREVIEW_MAX_CHARS) }));
    } catch (emitError) {
      console.error('gateway: could not record a connector failure', emitError);
    }
  }
}

// Harness: owns every turn.
// A bot is configuration; a turn is a running process. The harness takes what
// a driver emits, stamps it with thread/turn/bot, persists it, and only then
// publishes it. Nothing else in the system starts or stops an engine.

import { createHash, randomUUID } from 'node:crypto';
import type { EventBus } from '../core/bus.ts';
import {
  makeEvent,
  parseEvent,
  THREAD_ID_RE,
  type CanonicalEvent,
  type EventContext,
} from '../core/events.ts';
import { foldThread } from '../core/fold.ts';
import { InvalidThreadIdError, type ThreadStore } from '../core/store.ts';
import type { Driver, DriverOutput, McpServerSpec } from '../drivers/driver.ts';
import { UnknownBotError, type BotConfig, type BotSource } from '../registry/registry.ts';

export { UnknownBotError, type BotConfig, type BotSource };

/** A fixed list of bots, for tests and simple setups. `mcpServers` may be left out. */
export function fixedBots(
  bots: (Omit<BotConfig, 'mcpServers' | 'internalTools'> & Partial<Pick<BotConfig, 'mcpServers' | 'internalTools'>>)[],
): BotSource {
  const full = bots.map((bot) => ({ ...bot, mcpServers: bot.mcpServers ?? [], internalTools: bot.internalTools ?? [] }));
  return { list: () => full, get: (id) => full.find((bot) => bot.id === id) ?? null };
}

/** The bot exists, but the engine or model it is configured with is not available here. */
export class EngineUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineUnavailableError';
  }
}

export class TurnActiveError extends Error {
  constructor(threadId: string) {
    super(`thread ${threadId} already has an active turn`);
    this.name = 'TurnActiveError';
  }
}

type ActiveTurn = {
  threadId: string;
  botId: string;
  controller: AbortController;
  /** Settles when the turn is over. Never rejects. */
  finished: Promise<void>;
};

type HarnessDeps = {
  bus: EventBus;
  store: ThreadStore;
  drivers: Record<string, Driver>;
  bots: BotSource;
  /** MCP servers a bot may name. Optional: without it no bot gets any. */
  mcpCatalog?: Record<string, McpServerSpec>;
};

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Harness {
  private readonly bus: EventBus;
  private readonly store: ThreadStore;
  private readonly drivers: Record<string, Driver>;
  private readonly bots: BotSource;
  private readonly mcpCatalog: Record<string, McpServerSpec>;
  /** threadId -> its turn. A thread runs at most one turn at a time. */
  private readonly activeByThread = new Map<string, { turnId: string; botId: string }>();
  private readonly turns = new Map<string, ActiveTurn>();
  /** Last engine session per thread + bot + engine. Filled from disk once per thread, then kept current by emit. */
  private readonly sessions = new Map<string, { sessionRef: string; instructionsHash: string | null }>();
  private readonly sessionsLoaded = new Set<string>();

  constructor(deps: HarnessDeps) {
    this.bus = deps.bus;
    this.store = deps.store;
    this.drivers = deps.drivers;
    this.bots = deps.bots;
    this.mcpCatalog = deps.mcpCatalog ?? {};
  }

  listBots(): BotConfig[] {
    return this.bots.list();
  }

  /** True while this bot has a turn running. Editing or deleting it then would pull the rug from under the turn. */
  isBotBusy(botId: string): boolean {
    // activeByThread, not turns: a thread is reserved as soon as a message is
    // accepted, a moment before the turn itself is registered.
    for (const active of this.activeByThread.values()) if (active.botId === botId) return true;
    return false;
  }

  history(threadId: string): Promise<CanonicalEvent[]> {
    return this.store.read(threadId);
  }

  /**
   * Records the user message, starts the turn and returns. The rest of the
   * turn runs in the background; follow it through the bus.
   */
  async sendMessage(input: { threadId: string; botId: string; text: string }): Promise<{ turnId: string }> {
    const { threadId, botId, text } = input;
    if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) {
      throw new InvalidThreadIdError(threadId);
    }

    // Read at the start of every turn, so an edit applies from the next message on.
    const bot = this.bots.get(botId);
    if (!bot) throw new UnknownBotError(`unknown bot: ${botId}`);

    const separator = bot.model.indexOf('/');
    const engine = bot.model.slice(0, separator);
    const model = bot.model.slice(separator + 1);
    const driver = separator > 0 && Object.hasOwn(this.drivers, engine) ? this.drivers[engine] : undefined;
    if (!driver || model === '') {
      throw new EngineUnavailableError(`bot ${botId} points to an engine that is not available: ${bot.model}`);
    }

    // Reserve the thread before the first await. Two sendMessage calls made in
    // the same tick would otherwise both pass this check and start two turns.
    if (this.activeByThread.has(threadId)) throw new TurnActiveError(threadId);
    const turnId = randomUUID();
    this.activeByThread.set(threadId, { turnId, botId });

    const ctx: EventContext = { threadId, turnId, botId };
    try {
      await this.emit(makeEvent('user.message', { threadId, turnId: null, botId: null }, { text }));
      await this.emit(makeEvent('turn.started', ctx, { engine, model }));
    } catch (error) {
      this.activeByThread.delete(threadId);
      throw error;
    }

    const controller = new AbortController();
    const finished = this.runTurn(driver, ctx, controller, {
      engine,
      prompt: text,
      model,
      systemPrompt: bot.instructions,
      // A server that left the catalog is skipped: the bot still answers, without that tool.
      mcpServers: bot.mcpServers.flatMap((name) => (Object.hasOwn(this.mcpCatalog, name) ? [this.mcpCatalog[name]!] : [])),
    });
    this.turns.set(turnId, { threadId, botId, controller, finished });

    return { turnId };
  }

  /** Asks a running turn to stop. Returns false if it does not exist or already ended. */
  cancelTurn(turnId: string): boolean {
    const turn = this.turns.get(turnId);
    if (!turn) return false;
    turn.controller.abort();
    return true;
  }

  /**
   * Run once at startup. If the previous run died mid-turn, the history ends
   * without turn.completed or turn.failed and the window would show that
   * message streaming forever. This appends the missing ending.
   * Returns how many turns were closed.
   */
  async recoverInterrupted(): Promise<number> {
    let recovered = 0;
    for (const threadId of await this.store.listThreads()) {
      if (this.activeByThread.has(threadId)) continue;
      const state = foldThread(threadId, await this.store.read(threadId));
      const open = state.messages.find((m) => m.role === 'bot' && m.status === 'streaming');
      if (!open) continue;
      await this.emit(
        makeEvent('turn.failed', { threadId, turnId: open.id, botId: open.botId }, {
          code: 'driver_error',
          message: 'the core stopped before this turn finished',
        }),
      );
      recovered += 1;
    }
    return recovered;
  }

  /** Asks every running turn to stop. Used when the core shuts down. */
  cancelAll(): void {
    for (const turn of this.turns.values()) turn.controller.abort();
  }

  /** Resolves once no turn is running. */
  async idle(): Promise<void> {
    while (this.turns.size > 0) {
      await Promise.all([...this.turns.values()].map((turn) => turn.finished));
    }
  }

  /**
   * The engine's own conversation id from an earlier turn of this bot in this
   * thread, so the engine continues where it left off. It lives in the event
   * history, which is why it survives a restart. A session belongs to one
   * engine: if the bot moved to another engine, it starts fresh.
   *
   * It also belongs to one set of instructions. Measured on the claude CLI: a
   * resumed session keeps the system prompt it was created with and ignores a
   * new one. So after the instructions are edited, the bot starts a new
   * session; otherwise the edit would silently do nothing.
   */
  private async lastSessionRef(ctx: EventContext, engine: string, instructionsHash: string): Promise<string | null> {
    if (!this.sessionsLoaded.has(ctx.threadId)) {
      // The file holds one line per text chunk, so it is read once per thread
      // and not before every turn.
      for (const event of await this.store.read(ctx.threadId)) this.rememberSession(event);
      this.sessionsLoaded.add(ctx.threadId);
    }
    const session = this.sessions.get(sessionKey(ctx.threadId, ctx.botId, engine));
    return session && session.instructionsHash === instructionsHash ? session.sessionRef : null;
  }

  private rememberSession(event: CanonicalEvent): void {
    if (event.type !== 'session.ref') return;
    this.sessions.set(sessionKey(event.threadId, event.botId, event.data.engine), {
      sessionRef: event.data.sessionRef,
      instructionsHash: event.data.instructionsHash ?? null,
    });
  }

  /** Persist first, publish second: what a subscriber saw live is exactly what a replay returns. */
  private async emit(event: CanonicalEvent): Promise<void> {
    // The store validates when it reads. Validating here too means an event a
    // replay would drop is never written or shown in the first place.
    try {
      parseEvent(event);
    } catch {
      throw new Error(`driver emitted an invalid ${event.type} event`);
    }
    await this.store.append(event);
    this.rememberSession(event);
    this.bus.publish(event);
  }

  private async runTurn(
    driver: Driver,
    ctx: EventContext,
    controller: AbortController,
    request: { engine: string; prompt: string; model: string; systemPrompt: string; mcpServers: McpServerSpec[] },
  ): Promise<void> {
    const { engine, ...turn } = request;
    const instructionsHash = hashInstructions(turn.systemPrompt);
    try {
      const outputs = driver.runTurn({
        ...turn,
        mcpEndpoint: null,
        sessionRef: await this.lastSessionRef(ctx, engine, instructionsHash),
        signal: controller.signal,
      });
      for await (const output of outputs) {
        await this.emit(stamp(output, ctx, engine, instructionsHash));
      }
      await this.emit(makeEvent('turn.completed', ctx, {}));
    } catch (error) {
      const failed = makeEvent('turn.failed', ctx, {
        code: isAbort(error) ? 'cancelled' : 'driver_error',
        message: messageOf(error),
      });
      try {
        await this.emit(failed);
      } catch (persistError) {
        // The disk is refusing writes. Subscribers must still learn the turn is
        // over, otherwise the window would show it streaming forever.
        console.error('harness: could not persist turn.failed', persistError);
        this.bus.publish(failed);
      }
    } finally {
      // Whatever happened, the thread is free again and the turn is forgotten.
      if (ctx.turnId !== null) this.turns.delete(ctx.turnId);
      if (this.activeByThread.get(ctx.threadId)?.turnId === ctx.turnId) this.activeByThread.delete(ctx.threadId);
    }
  }
}

function sessionKey(threadId: string, botId: string | null, engine: string): string {
  return JSON.stringify([threadId, botId, engine]);
}

/** A driver output plus the context only the harness knows. */
/** Enough to tell two sets of instructions apart; the text itself is not stored with the session. */
function hashInstructions(instructions: string): string {
  return createHash('sha256').update(instructions).digest('hex').slice(0, 16);
}

function stamp(output: DriverOutput, ctx: EventContext, engine: string, instructionsHash: string): CanonicalEvent {
  switch (output.type) {
    case 'text.delta':
      return makeEvent('text.delta', ctx, output.data);
    case 'text.done':
      return makeEvent('text.done', ctx, output.data);
    case 'turn.usage':
      return makeEvent('turn.usage', ctx, output.data);
    case 'tool.requested':
      return makeEvent('tool.requested', ctx, output.data);
    case 'tool.result':
      return makeEvent('tool.result', ctx, output.data);
    case 'session.ref':
      return makeEvent('session.ref', ctx, { engine, sessionRef: output.data.sessionRef, instructionsHash });
  }
}

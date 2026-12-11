// Harness: owns every turn.
// A bot is configuration; a turn is a running process. The harness takes what
// a driver emits, stamps it with thread/turn/bot, persists it, and only then
// publishes it. Nothing else in the system starts or stops an engine.

import { createHash, randomUUID } from 'node:crypto';
import type { EventBus } from '../core/bus.ts';
import {
  makeEvent,
  parseEvent,
  TASK_MAX_CHARS,
  THREAD_ID_RE,
  type CanonicalEvent,
  type EventContext,
} from '../core/events.ts';
import { foldThread } from '../core/fold.ts';
import { InvalidThreadIdError, type ThreadStore } from '../core/store.ts';
import type { Driver, DriverOutput } from '../drivers/driver.ts';
import { TurnTokens, type TurnGrant } from '../gateway/tokens.ts';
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

/** A delegation that was refused or did not produce an answer. The message is written for the model to read. */
export class DelegationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DelegationError';
  }
}

/** Refused because of the depth or the number of child turns. */
export class DelegationLimitError extends DelegationError {
  constructor(message: string) {
    super(message);
    this.name = 'DelegationLimitError';
  }
}

export type DelegationLimits = {
  /** How deep delegation goes: 2 means root, child, grandchild. */
  maxDepth: number;
  /** Child turns one request may start, counting every level. */
  maxChildren: number;
  childTimeoutMs: number;
};

const DEFAULT_LIMITS: DelegationLimits = { maxDepth: 2, maxChildren: 8, childTimeoutMs: 10 * 60_000 };

type TurnRequest = { engine: string; prompt: string; model: string; systemPrompt: string; hasTools: boolean };
type TurnScope = { rootTurnId: string; depth: number; child: boolean };
type TurnOutcome = { ok: true; text: string } | { ok: false; cancelled: boolean; message: string };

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
  /** Shared with the gateway, which uses the token to know which turn is calling. */
  tokens?: TurnTokens;
  /** Where the gateway listens; null while it is not up (then turns get no tools). */
  gatewayUrl?: () => string | null;
  /** Starts the bot's connectors; awaited before the engine is launched. */
  prepareTools?: (grant: TurnGrant) => Promise<void>;
  limits?: Partial<DelegationLimits>;
};

function abortError(): Error {
  const error = new Error('the turn was cancelled');
  error.name = 'AbortError';
  return error;
}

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
  private readonly tokens: TurnTokens;
  private readonly gatewayUrl: () => string | null;
  private readonly prepareTools: (grant: TurnGrant) => Promise<void>;
  private readonly limits: DelegationLimits;
  /** Root turn id -> how many child turns it has started so far. Present only while the root runs. */
  private readonly roots = new Map<string, number>();
  /** threadId -> its root turn. A thread runs at most one root turn at a time. */
  private readonly activeByThread = new Map<string, { turnId: string; botId: string }>();
  /** Every running turn, root or child. */
  private readonly turns = new Map<string, ActiveTurn>();
  /** Last engine session per thread + bot + engine. Filled from disk once per thread, then kept current by emit. */
  private readonly sessions = new Map<string, { sessionRef: string; instructionsHash: string | null }>();
  private readonly sessionsLoaded = new Set<string>();

  constructor(deps: HarnessDeps) {
    this.bus = deps.bus;
    this.store = deps.store;
    this.drivers = deps.drivers;
    this.bots = deps.bots;
    this.tokens = deps.tokens ?? new TurnTokens();
    this.gatewayUrl = deps.gatewayUrl ?? (() => null);
    this.prepareTools = deps.prepareTools ?? (async () => {});
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
  }

  listBots(): BotConfig[] {
    return this.bots.list();
  }

  /** True while this bot has a turn running. Editing or deleting it then would pull the rug from under the turn. */
  isBotBusy(botId: string): boolean {
    // activeByThread, not turns: a thread is reserved as soon as a message is
    // accepted, a moment before the turn itself is registered.
    for (const active of this.activeByThread.values()) if (active.botId === botId) return true;
    // A bot doing a task another bot delegated is busy too.
    for (const turn of this.turns.values()) if (turn.botId === botId) return true;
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

    const { engine, model, driver } = this.engineOf(bot);

    // Reserve the thread before the first await. Two sendMessage calls made in
    // the same tick would otherwise both pass this check and start two turns.
    if (this.activeByThread.has(threadId)) throw new TurnActiveError(threadId);
    const turnId = randomUUID();
    this.activeByThread.set(threadId, { turnId, botId });
    this.roots.set(turnId, 0);

    const ctx: EventContext = { threadId, turnId, botId };
    try {
      await this.emit(makeEvent('user.message', { threadId, turnId: null, botId: null }, { text }));
      await this.emit(makeEvent('turn.started', ctx, { engine, model }));
    } catch (error) {
      this.activeByThread.delete(threadId);
      this.roots.delete(turnId);
      throw error;
    }

    const controller = new AbortController();
    const finished = this.execute(
      driver,
      { threadId, turnId, botId },
      controller,
      { engine, prompt: text, model, systemPrompt: bot.instructions, hasTools: hasTools(bot) },
      { rootTurnId: turnId, depth: 0, child: false },
    ).then(() => undefined);
    this.turns.set(turnId, { threadId, botId, controller, finished });

    return { turnId };
  }

  /**
   * Runs a task for another bot inside the request that `parent` belongs to,
   * and resolves with that bot's final answer.
   *
   * The child is a normal turn in the same thread, with three differences: it
   * has no user message (the task is its prompt), it always starts a fresh
   * engine session (it sees only the task, not the conversation), and it ends
   * when its parent ends. Rejects with a DelegationError when it is refused,
   * fails or is cancelled.
   */
  async runChildTurn(parent: TurnGrant, input: { botId: string; task: string }, signal?: AbortSignal): Promise<string> {
    const { botId, task } = input;
    if (typeof task !== 'string' || task.trim() === '' || task.length > TASK_MAX_CHARS) {
      throw new DelegationError(`task must be 1 to ${TASK_MAX_CHARS} characters`);
    }
    if (typeof botId !== 'string' || botId === parent.botId) throw new DelegationError('a bot cannot delegate to itself');
    const bot = this.bots.get(botId);
    if (!bot) throw new UnknownBotError(`unknown bot: ${botId}`);
    const { engine, model, driver } = this.engineOf(bot);

    if (parent.signal.aborted || signal?.aborted) throw new DelegationError('the turn that asked was cancelled');
    const used = this.roots.get(parent.rootTurnId);
    if (used === undefined || !this.turns.has(parent.turnId)) throw new DelegationError('the turn that asked is over');
    const depth = parent.depth + 1;
    if (depth > this.limits.maxDepth) {
      throw new DelegationLimitError(`delegation is limited to ${this.limits.maxDepth} levels`);
    }
    if (used >= this.limits.maxChildren) {
      throw new DelegationLimitError(`one request can delegate at most ${this.limits.maxChildren} times`);
    }
    // Counted before the first await: two delegations asked at once cannot both take the last slot.
    this.roots.set(parent.rootTurnId, used + 1);

    const turnId = randomUUID();
    const ctx = { threadId: parent.threadId, turnId, botId };
    const controller = new AbortController();
    let timedOut = false;
    const stop = () => controller.abort();
    parent.signal.addEventListener('abort', stop, { once: true });
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.limits.childTimeoutMs);

    let markFinished = () => {};
    const finished = new Promise<void>((resolve) => (markFinished = resolve));
    this.turns.set(turnId, { threadId: parent.threadId, botId, controller, finished });
    try {
      await this.emit(makeEvent('turn.started', ctx, { engine, model, parentTurnId: parent.turnId, task }));
      const outcome = await this.execute(
        driver,
        ctx,
        controller,
        { engine, prompt: task, model, systemPrompt: bot.instructions, hasTools: hasTools(bot) },
        { rootTurnId: parent.rootTurnId, depth, child: true },
        () => (timedOut ? 'the delegated task took too long' : null),
      );
      if (outcome.ok) return outcome.text;
      throw new DelegationError(
        outcome.cancelled ? 'the delegated task was cancelled' : `the delegated task failed: ${outcome.message}`,
      );
    } finally {
      clearTimeout(timer);
      parent.signal.removeEventListener('abort', stop);
      signal?.removeEventListener('abort', stop);
      this.turns.delete(turnId);
      markFinished();
    }
  }

  /** Splits "engine/model" and finds the driver; the bot may point to an engine this machine does not have. */
  private engineOf(bot: BotConfig): { engine: string; model: string; driver: Driver } {
    const separator = bot.model.indexOf('/');
    const engine = bot.model.slice(0, separator);
    const model = bot.model.slice(separator + 1);
    const driver = separator > 0 && Object.hasOwn(this.drivers, engine) ? this.drivers[engine] : undefined;
    if (!driver || model === '') {
      throw new EngineUnavailableError(`bot ${bot.id} points to an engine that is not available: ${bot.model}`);
    }
    return { engine, model, driver };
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
      // Children first, the root last: each ending then applies to a turn still open.
      const open = state.messages.filter((m) => m.role === 'bot' && m.status === 'streaming').reverse();
      for (const message of open) {
        await this.emit(
          makeEvent('turn.failed', { threadId, turnId: message.id, botId: message.botId }, {
            code: 'driver_error',
            message: 'the core stopped before this turn finished',
          }),
        );
        recovered += 1;
      }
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

  /**
   * Persist first, publish second: what a subscriber saw live is exactly what a replay returns.
   * Public because the gateway records tool calls through here too.
   */
  async emit(event: CanonicalEvent): Promise<void> {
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

  /**
   * Runs one turn, root or child, from the driver's first output to the
   * turn.completed or turn.failed that ends it. Never rejects.
   */
  private async execute(
    driver: Driver,
    ctx: { threadId: string; turnId: string; botId: string },
    controller: AbortController,
    request: TurnRequest,
    scope: TurnScope,
    /** Why the turn was stopped, when it was not a plain cancel. */
    stopReason: () => string | null = () => null,
  ): Promise<TurnOutcome> {
    const { engine, hasTools: botHasTools, ...turn } = request;
    const instructionsHash = hashInstructions(turn.systemPrompt);
    const grant: TurnGrant = {
      threadId: ctx.threadId,
      turnId: ctx.turnId,
      botId: ctx.botId,
      rootTurnId: scope.rootTurnId,
      depth: scope.depth,
      signal: controller.signal,
    };
    // The token lives exactly as long as the turn: issued here, revoked in the finally below.
    const token = this.tokens.issue(grant);
    const url = this.gatewayUrl();
    /**
     * A bot's configured tools must never be missing in silence. If the engine
     * went through the whole turn without once reaching the gateway, it ran
     * without them, and the conversation says so.
     */
    const recordUnreached = async () => {
      if (!botHasTools || grant.reached) return;
      const toolId = randomUUID();
      const preview = url === null ? 'the gateway is not running' : 'the engine did not load the tools of this bot';
      try {
        await this.emit(makeEvent('tool.requested', ctx, { toolId, name: 'gateway · connect', input: '{}' }));
        await this.emit(makeEvent('tool.result', ctx, { toolId, ok: false, preview }));
      } catch (error) {
        console.error('harness: could not record that the tools were not loaded', error);
      }
    };
    let streamed = '';
    let final: string | null = null;
    try {
      // Connectors start before the engine does, so its first request for the tool list is answered at once.
      if (url !== null) await this.prepareTools(grant).catch((error) => console.error('harness: could not prepare tools', error));
      const outputs = driver.runTurn({
        ...turn,
        mcpEndpoint: url === null ? null : { url, token },
        // A child sees only its task: it never continues an earlier session.
        sessionRef: scope.child ? null : await this.lastSessionRef(ctx, engine, instructionsHash),
        signal: controller.signal,
      });
      for await (const output of outputs) {
        // A cancelled turn records nothing more, even if the driver keeps talking.
        if (controller.signal.aborted) throw abortError();
        if (output.type === 'text.delta') streamed += output.data.text;
        if (output.type === 'text.done') final = output.data.text;
        // Nor is a child's session remembered: the next task starts fresh too.
        if (scope.child && output.type === 'session.ref') continue;
        await this.emit(stamp(output, ctx, engine, instructionsHash));
      }
      await recordUnreached();
      await this.emit(makeEvent('turn.completed', ctx, {}));
      return { ok: true, text: final ?? streamed };
    } catch (error) {
      const reason = stopReason();
      const cancelled = reason === null && isAbort(error);
      const message = reason ?? messageOf(error);
      if (!cancelled) await recordUnreached();
      const failed = makeEvent('turn.failed', ctx, { code: cancelled ? 'cancelled' : 'driver_error', message });
      try {
        await this.emit(failed);
      } catch (persistError) {
        // The disk is refusing writes. Subscribers must still learn the turn is
        // over, otherwise the window would show it streaming forever.
        console.error('harness: could not persist turn.failed', persistError);
        this.bus.publish(failed);
      }
      return { ok: false, cancelled, message };
    } finally {
      this.tokens.revoke(token);
      // Whatever this turn started (child turns) ends with it.
      controller.abort();
      // Whatever happened, the thread is free again and the turn is forgotten.
      this.turns.delete(ctx.turnId);
      if (!scope.child) {
        this.roots.delete(ctx.turnId);
        if (this.activeByThread.get(ctx.threadId)?.turnId === ctx.turnId) this.activeByThread.delete(ctx.threadId);
      }
    }
  }
}

function hasTools(bot: BotConfig): boolean {
  return bot.mcpServers.length > 0 || bot.internalTools.length > 0;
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
    case 'session.ref':
      return makeEvent('session.ref', ctx, { engine, sessionRef: output.data.sessionRef, instructionsHash });
  }
}

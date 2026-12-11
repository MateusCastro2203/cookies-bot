import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { EventBus } from '../../src/core/bus.ts';
import { makeEvent, type CanonicalEvent } from '../../src/core/events.ts';
import { foldThread } from '../../src/core/fold.ts';
import { ThreadStore } from '../../src/core/store.ts';
import type { Driver, DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { TurnTokens, type TurnGrant } from '../../src/gateway/tokens.ts';
import { DelegationError, DelegationLimitError, fixedBots, Harness } from '../../src/harness/harness.ts';

let root: string;
let bus: EventBus;
let store: ThreadStore;
let tokens: TurnTokens;
let harness: Harness;
let seen: CanonicalEvent[];
let inputs: TurnInput[];
let grants: TurnGrant[];
let gatewayUrl: string | null;
let prepared: string[];
let prepareImpl: () => Promise<void>;

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

const untilAbort = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });

/**
 * A driver whose "model" follows the prompt:
 *   say <text>                 answers with the text
 *   delegate <bot> <task>      hands the task to another bot and answers "got: <its answer>"
 *   many <n>                   delegates "say i" to b, n times in a row
 *   both                       delegates to b and c at the same time
 *   fail                       the engine breaks
 *   wait                       never answers until cancelled
 */
const driver: Driver = {
  id: 'eng',
  async probe() {
    return { installed: true, loggedIn: true, models: ['m'] };
  },
  async *runTurn(input: TurnInput): AsyncIterable<DriverOutput> {
    inputs.push(input);
    const grant = input.mcpEndpoint ? tokens.resolve(input.mcpEndpoint.token) : null;
    if (grant) grants.push(grant);
    // What the gateway does when a real engine lists its tools.
    if (grant && !input.prompt.startsWith('deaf')) grant.reached = true;
    const delegate = (botId: string, task: string) =>
      harness.runChildTurn(grant!, { botId, task }).catch((error: Error) => `error: ${error.message}`);

    yield { type: 'session.ref', data: { sessionRef: `session-${inputs.length}` } };
    // "deaf " in front means: an engine that never talks to the gateway.
    const [verb, ...rest] = input.prompt.replace(/^deaf /, '').split(' ');
    let text = '';
    if (verb === 'say') text = rest.join(' ');
    else if (verb === 'fail') throw new Error('boom');
    else if (verb === 'wait') await untilAbort(input.signal);
    else if (verb === 'delegate') text = `got: ${await delegate(rest[0]!, rest.slice(1).join(' '))}`;
    else if (verb === 'many') {
      const results: string[] = [];
      for (let i = 0; i < Number(rest[0]); i += 1) results.push(await delegate('b', `say ${i}`));
      text = results.join('|');
    } else if (verb === 'both') text = (await Promise.all([delegate('b', 'say from b'), delegate('c', 'say from c')])).join('|');
    yield { type: 'text.delta', data: { text } };
    yield { type: 'text.done', data: { text } };
  },
};

function build(limits?: { maxDepth?: number; maxChildren?: number; childTimeoutMs?: number }) {
  harness = new Harness({
    bus,
    store,
    drivers: { eng: driver },
    bots: fixedBots([
      { id: 'a', name: 'A', instructions: '', model: 'eng/m' },
      { id: 'b', name: 'B', instructions: '', model: 'eng/m' },
      { id: 'c', name: 'C', instructions: '', model: 'eng/m' },
      { id: 'ghost', name: 'Ghost', instructions: '', model: 'missing/m' },
      { id: 'tooled', name: 'Tooled', instructions: '', model: 'eng/m', mcpServers: ['notes'] },
      { id: 'boss', name: 'Boss', instructions: '', model: 'eng/m', internalTools: ['delegate'] },
    ]),
    tokens,
    gatewayUrl: () => gatewayUrl,
    prepareTools: async (grant) => {
      prepared.push(`${grant.botId}:${inputs.length}`);
      await prepareImpl();
    },
    limits,
  });
  return harness;
}

async function ask(text: string) {
  const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text });
  await harness.idle();
  return turnId;
}

const started = () => seen.filter((e) => e.type === 'turn.started');
const finalText = (turnId: string) => {
  const done = seen.find((e) => e.type === 'text.done' && e.turnId === turnId);
  return done?.type === 'text.done' ? done.data.text : null;
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cookies-child-'));
  bus = new EventBus();
  store = new ThreadStore(root);
  tokens = new TurnTokens();
  seen = [];
  inputs = [];
  grants = [];
  gatewayUrl = 'http://127.0.0.1:1/mcp';
  prepared = [];
  prepareImpl = async () => {};
  bus.subscribe((e) => seen.push(e));
  build();
});

afterEach(async () => {
  harness.cancelAll();
  await harness.idle();
  await rm(root, { recursive: true, force: true });
});

describe('turn tokens', () => {
  test('every turn gets the gateway address and a token that names it', async () => {
    const turnId = await ask('say hi');
    expect(inputs[0]!.mcpEndpoint).toEqual({ url: 'http://127.0.0.1:1/mcp', token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(grants[0]).toMatchObject({ threadId: 'dm-a', turnId, botId: 'a', rootTurnId: turnId, depth: 0 });
  });

  test('without a gateway the driver gets no endpoint', async () => {
    gatewayUrl = null;
    await ask('say hi');
    expect(inputs[0]!.mcpEndpoint).toBeNull();
  });

  test.each(['say hi', 'fail'])('the token stops working when the turn "%s" ends', async (text) => {
    await ask(text);
    expect(tokens.resolve(inputs[0]!.mcpEndpoint!.token)).toBeNull();
  });

  test('two turns never share a token', async () => {
    await ask('say one');
    await ask('say two');
    expect(inputs[0]!.mcpEndpoint!.token).not.toBe(inputs[1]!.mcpEndpoint!.token);
  });
});

describe('child turns', () => {
  test('a delegated task runs as a turn of the other bot in the same thread and its answer goes back to the parent', async () => {
    const rootId = await ask('delegate b say the answer');

    expect(finalText(rootId)).toBe('got: the answer');
    expect(seen.filter((e) => e.type === 'user.message')).toHaveLength(1);
    const child = started()[1]!;
    expect(child).toMatchObject({
      threadId: 'dm-a',
      botId: 'b',
      data: { engine: 'eng', model: 'm', parentTurnId: rootId, task: 'say the answer' },
    });
    const order = seen.filter((e) => e.type === 'turn.started' || e.type === 'turn.completed').map((e) => `${e.type}:${e.botId}`);
    expect(order).toEqual(['turn.started:a', 'turn.started:b', 'turn.completed:b', 'turn.completed:a']);
    expect(inputs[1]).toMatchObject({ prompt: 'say the answer', sessionRef: null });
    expect(grants[1]).toMatchObject({ turnId: child.turnId, botId: 'b', rootTurnId: rootId, depth: 1 });

    const state = foldThread('dm-a', await store.read('dm-a'));
    expect(state.messages.map((m) => [m.role, m.botId, m.status, m.parentTurnId])).toEqual([
      ['user', null, 'done', null],
      ['bot', 'a', 'done', null],
      ['bot', 'b', 'done', rootId],
    ]);
  });

  test('a child that fails rejects the delegation and the parent carries on', async () => {
    const rootId = await ask('delegate b fail');
    expect(finalText(rootId)).toBe('got: error: the delegated task failed: boom');
    expect(seen.filter((e) => e.type === 'turn.failed').map((e) => e.botId)).toEqual(['b']);
    expect(seen.at(-1)).toMatchObject({ type: 'turn.completed', turnId: rootId });
  });

  test('a child starts a fresh engine session every time and its session is never remembered', async () => {
    await ask('delegate b say one');
    await ask('delegate b say two');
    const children = inputs.filter((input) => input.prompt.startsWith('say'));
    expect(children.map((input) => input.sessionRef)).toEqual([null, null]);
    const childTurnIds = new Set(started().filter((e) => e.botId === 'b').map((e) => e.turnId));
    expect(seen.filter((e) => e.type === 'session.ref' && childTurnIds.has(e.turnId))).toEqual([]);
    // The root bot still resumes its own session.
    expect(inputs[2]!.sessionRef).toBe('session-1');
  });

  test('delegation stops at the depth limit: a to b to c works, c to anyone does not', async () => {
    const rootId = await ask('delegate b delegate c delegate b say deep');
    expect(finalText(rootId)).toBe('got: got: got: error: delegation is limited to 2 levels');
    expect(started().map((e) => e.botId)).toEqual(['a', 'b', 'c']);
    expect(seen.at(-1)).toMatchObject({ type: 'turn.completed', turnId: rootId });
  });

  test('a loop between two bots ends at the depth limit instead of running forever', async () => {
    const rootId = await ask('delegate b delegate a delegate b delegate a say x');
    expect(finalText(rootId)).toContain('delegation is limited to 2 levels');
    expect(started()).toHaveLength(3);
  });

  test('one request starts at most 8 child turns', async () => {
    const rootId = await ask('many 9');
    expect(finalText(rootId)).toBe('0|1|2|3|4|5|6|7|error: one request can delegate at most 8 times');
    expect(started()).toHaveLength(9);
  });

  test('the count of child turns is per request, across all levels', async () => {
    build({ maxChildren: 2 });
    const rootId = await ask('delegate b delegate c delegate b say x');
    expect(finalText(rootId)).toBe('got: got: got: error: delegation is limited to 2 levels');
    seen.length = 0;
    const second = await ask('delegate b many 3');
    expect(finalText(second)).toBe('got: error: a bot cannot delegate to itself|error: a bot cannot delegate to itself|error: a bot cannot delegate to itself');
    seen.length = 0;
    const third = await ask('many 3');
    expect(finalText(third)).toBe('0|1|error: one request can delegate at most 2 times');
  });

  test.each([
    ['itself', 'a', 'say x', 'a bot cannot delegate to itself'],
    ['a bot that does not exist', 'nobody', 'say x', 'unknown bot: nobody'],
    ['a bot whose engine is missing', 'ghost', 'say x', 'not available'],
    ['an empty task', 'b', '', 'task must be 1 to 4000 characters'],
    ['a task that is too long', 'b', 'x'.repeat(4_001), 'task must be 1 to 4000 characters'],
  ])('delegating to %s is refused and no turn starts', async (_name, bot, task, message) => {
    const rootId = await ask(`delegate ${bot} ${task}`);
    expect(finalText(rootId)).toContain(message);
    expect(started()).toHaveLength(1);
  });

  test('two children at once keep their events apart and both answers come back', async () => {
    const rootId = await ask('both');
    expect(finalText(rootId)).toBe('from b|from c');
    const children = started().slice(1);
    expect(children.map((e) => e.botId).sort()).toEqual(['b', 'c']);
    for (const child of children) {
      const own = seen.filter((e) => e.turnId === child.turnId);
      expect(own.every((e) => e.botId === child.botId)).toBe(true);
      expect(own.map((e) => e.type)).toEqual(['turn.started', 'text.delta', 'text.done', 'turn.completed']);
    }
  });

  test('cancelling the root cancels the child; both end as cancelled and nothing stays running', async () => {
    const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'delegate b delegate c wait' });
    await until(() => started().length === 3);
    expect(harness.isBotBusy('c')).toBe(true);

    harness.cancelTurn(turnId);
    await harness.idle();

    const failed = seen.filter((e) => e.type === 'turn.failed');
    expect(failed.map((e) => [e.botId, e.type === 'turn.failed' && e.data.code])).toEqual([
      ['c', 'cancelled'],
      ['b', 'cancelled'],
      ['a', 'cancelled'],
    ]);
    expect(['a', 'b', 'c'].map((id) => harness.isBotBusy(id))).toEqual([false, false, false]);
    const state = foldThread('dm-a', await store.read('dm-a'));
    expect(state.messages.filter((m) => m.status === 'streaming')).toEqual([]);
    expect(state.activeTurnId).toBeNull();
  });

  test('the bot doing a delegated task is busy until it ends', async () => {
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'delegate b wait' });
    await until(() => started().length === 2);
    expect(harness.isBotBusy('b')).toBe(true);
    harness.cancelAll();
    await harness.idle();
    expect(harness.isBotBusy('b')).toBe(false);
  });

  test('a child that takes too long is stopped and the parent is told', async () => {
    build({ childTimeoutMs: 30 });
    const rootId = await ask('delegate b wait');
    expect(finalText(rootId)).toBe('got: error: the delegated task failed: the delegated task took too long');
    expect(seen.find((e) => e.type === 'turn.failed')).toMatchObject({ botId: 'b', data: { code: 'driver_error' } });
    expect(seen.at(-1)).toMatchObject({ type: 'turn.completed', turnId: rootId });
  });

  test('the caller can cancel one delegation without cancelling the root', async () => {
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'wait' });
    await until(() => grants.length === 1);
    const controller = new AbortController();
    const pending = harness.runChildTurn(grants[0]!, { botId: 'b', task: 'wait' }, controller.signal);
    await until(() => started().length === 2);
    controller.abort();
    await expect(pending).rejects.toThrow('the delegated task was cancelled');
    expect(harness.isBotBusy('a')).toBe(true);
  });

  test('a grant whose turn is over cannot delegate any more', async () => {
    await ask('say hi');
    await expect(harness.runChildTurn(grants[0]!, { botId: 'b', task: 'say x' })).rejects.toThrow(DelegationError);
    expect(started()).toHaveLength(1);
  });

  test('limit errors are their own kind', async () => {
    build({ maxDepth: 0 });
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'wait' });
    await until(() => grants.length === 1);
    await expect(harness.runChildTurn(grants[0]!, { botId: 'b', task: 'say x' })).rejects.toThrow(DelegationLimitError);
  });

  test('a child still running when its parent ends is stopped', async () => {
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'wait' });
    await until(() => grants.length === 1);
    const pending = harness.runChildTurn(grants[0]!, { botId: 'b', task: 'wait' }).catch((error: Error) => error.message);
    await until(() => started().length === 2);
    harness.cancelAll();
    await harness.idle();
    expect(await pending).toBe('the delegated task was cancelled');
  });

  test('recoverInterrupted also closes child turns the previous run left open', async () => {
    const rootCtx = { threadId: 'dm-a', turnId: 'r1', botId: 'a' };
    await store.append(makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text: 'x' }));
    await store.append(makeEvent('turn.started', rootCtx, { engine: 'eng', model: 'm' }));
    await store.append(makeEvent('turn.started', { threadId: 'dm-a', turnId: 'c1', botId: 'b' }, { engine: 'eng', model: 'm', parentTurnId: 'r1' }));

    expect(await harness.recoverInterrupted()).toBe(2);
    const events = await store.read('dm-a');
    expect(events.slice(-2).map((e) => [e.type, e.turnId])).toEqual([
      ['turn.failed', 'c1'],
      ['turn.failed', 'r1'],
    ]);
    expect(foldThread('dm-a', events).messages.filter((m) => m.status === 'streaming')).toEqual([]);
    expect(await harness.recoverInterrupted()).toBe(0);
  });
});

describe('a bot with tools whose engine never reaches the gateway', () => {
  const askBot = async (botId: string, text: string) => {
    await harness.sendMessage({ threadId: `dm-${botId}`, botId, text });
    await harness.idle();
  };
  const toolEvents = () => seen.filter((e) => e.type === 'tool.requested' || e.type === 'tool.result');

  test.each(['tooled', 'boss'])('%s: the failure is recorded in the conversation, before the turn ends', async (botId) => {
    await askBot(botId, 'deaf say hi');
    expect(seen.slice(-3).map((e) => e.type)).toEqual(['tool.requested', 'tool.result', 'turn.completed']);
    const [requested, result] = toolEvents();
    expect(requested).toMatchObject({ botId, data: { name: 'gateway · connect' } });
    expect(result).toMatchObject({ botId, data: { ok: false, preview: 'the engine did not load the tools of this bot' } });
  });

  test('also when the engine fails', async () => {
    await askBot('tooled', 'deaf fail');
    expect(seen.slice(-3).map((e) => e.type)).toEqual(['tool.requested', 'tool.result', 'turn.failed']);
  });

  test('also when the gateway is not up at all', async () => {
    gatewayUrl = null;
    await askBot('tooled', 'say hi');
    expect(toolEvents().map((e) => e.type === 'tool.result' && e.data.preview).filter(Boolean)).toEqual(['the gateway is not running']);
  });

  test('an engine that did reach the gateway records nothing', async () => {
    await askBot('tooled', 'say hi');
    expect(toolEvents()).toEqual([]);
  });

  test('a bot with no tools records nothing', async () => {
    await askBot('a', 'deaf say hi');
    expect(toolEvents()).toEqual([]);
  });

  test('a cancelled turn records nothing', async () => {
    const { turnId } = await harness.sendMessage({ threadId: 'dm-tooled', botId: 'tooled', text: 'deaf wait' });
    await until(() => inputs.length === 1);
    harness.cancelTurn(turnId);
    await harness.idle();
    expect(toolEvents()).toEqual([]);
  });
});

describe('connectors are loaded before the engine starts', () => {
  test('every turn, root or child, prepares its tools before the driver runs', async () => {
    await ask('delegate b say x');
    expect(prepared).toEqual(['a:0', 'b:1']);
  });

  test('a preparation that fails does not fail the turn', async () => {
    prepareImpl = async () => {
      throw new Error('connector pool gone');
    };
    const rootId = await ask('say hi');
    expect(finalText(rootId)).toBe('hi');
  });
});

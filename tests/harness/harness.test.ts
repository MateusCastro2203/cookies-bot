import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventBus } from '../../src/core/bus.ts';
import type { CanonicalEvent } from '../../src/core/events.ts';
import { InvalidThreadIdError, ThreadStore } from '../../src/core/store.ts';
import type { Driver, DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { FakeDriver, type FakeScript } from '../../src/drivers/fake.ts';
import { EngineUnavailableError, fixedBots, Harness, TurnActiveError, UnknownBotError, type BotConfig } from '../../src/harness/harness.ts';

const bots: Omit<BotConfig, 'mcpServers' | 'internalTools'>[] = [
  { id: 'a', name: 'Bot A', instructions: 'be brief', model: 'fake/fast' },
  { id: 'b', name: 'Bot B', instructions: '', model: 'fake/careful' },
  { id: 'ghost', name: 'No engine', instructions: '', model: 'missing/any' },
];

const longReply = Array.from({ length: 30 }, (_, i) => `w${i} `);

function scriptWith(delayMs: number): FakeScript {
  return {
    delayMs,
    replies: [
      { match: '^!error', chunks: ['starting…'], error: 'scripted failure' },
      { match: '^long', chunks: longReply },
    ],
  };
}

let root: string;
let bus: EventBus;
let store: ThreadStore;
let seen: CanonicalEvent[];

function makeHarness(delayMs = 0, drivers?: Record<string, Driver>) {
  return new Harness({
    bus,
    store,
    drivers: drivers ?? { fake: new FakeDriver(scriptWith(delayMs)) },
    bots: fixedBots(bots),
  });
}

const types = (events: CanonicalEvent[]) => events.map((e) => e.type);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cookies-harness-'));
  bus = new EventBus();
  store = new ThreadStore(root);
  seen = [];
  bus.subscribe((e) => seen.push(e));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Harness', () => {
  test('a successful turn publishes the full sequence', async () => {
    const harness = makeHarness();
    const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello there' });
    await harness.idle();

    expect(types(seen)).toEqual([
      'user.message',
      'turn.started',
      'text.delta',
      'text.delta',
      'text.delta',
      'text.done',
      'turn.usage',
      'turn.completed',
    ]);
    expect(seen.every((e) => e.threadId === 'dm-a')).toBe(true);
    expect(seen[0]).toMatchObject({ turnId: null, botId: null, data: { text: 'hello there' } });
    for (const e of seen.slice(1)) expect(e).toMatchObject({ turnId, botId: 'a' });
  });

  test('what is in the store equals what went through the bus, in the same order', async () => {
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();

    expect(await store.read('dm-a')).toEqual(seen);
    expect(await harness.history('dm-a')).toEqual(seen);
  });

  test('an event is already on disk by the time a subscriber receives it', async () => {
    const harness = makeHarness();
    const missingOnDisk: string[] = [];
    const checks: Promise<void>[] = [];
    bus.subscribe((e) => {
      checks.push(
        store.read(e.threadId).then((persisted) => {
          if (!persisted.some((p) => p.id === e.id)) missingOnDisk.push(e.type);
        }),
      );
    });

    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();
    await Promise.all(checks);

    expect(missingOnDisk).toEqual([]);
  });

  test('turn.started carries the engine and model of the bot', async () => {
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-b', botId: 'b', text: 'hi' });
    await harness.idle();

    expect(seen.find((e) => e.type === 'turn.started')?.data).toEqual({ engine: 'fake', model: 'careful' });
  });

  test('the driver receives the prompt, the model and the bot instructions', async () => {
    const inputs: TurnInput[] = [];
    const spy: Driver = {
      id: 'fake',
      probe: async () => ({ installed: true, loggedIn: true, models: [] }),
      async *runTurn(input): AsyncGenerator<DriverOutput> {
        inputs.push(input);
      },
    };
    const harness = makeHarness(0, { fake: spy });
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'do it' });
    await harness.idle();

    expect(inputs[0]).toMatchObject({ prompt: 'do it', model: 'fast', systemPrompt: 'be brief' });
  });

  test('sendMessage returns before the turn finishes', async () => {
    const harness = makeHarness(10);
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });

    expect(types(seen)).toContain('turn.started');
    expect(types(seen)).not.toContain('turn.completed');

    await harness.idle();
    expect(types(seen)).toContain('turn.completed');
  });

  test('an unknown bot throws UnknownBotError and records nothing', async () => {
    const harness = makeHarness();
    await expect(harness.sendMessage({ threadId: 'dm-a', botId: 'nobody', text: 'hi' })).rejects.toBeInstanceOf(
      UnknownBotError,
    );
    expect(seen).toEqual([]);
    expect(await store.read('dm-a')).toEqual([]);
  });

  test('a bot whose engine has no registered driver throws EngineUnavailableError', async () => {
    const harness = makeHarness();
    await expect(harness.sendMessage({ threadId: 'dm-a', botId: 'ghost', text: 'hi' })).rejects.toBeInstanceOf(
      EngineUnavailableError,
    );
    expect(seen).toEqual([]);
  });

  test('an invalid threadId rejects with InvalidThreadIdError and records nothing', async () => {
    const harness = makeHarness();
    await expect(harness.sendMessage({ threadId: '../x', botId: 'a', text: 'hi' })).rejects.toBeInstanceOf(
      InvalidThreadIdError,
    );
    expect(seen).toEqual([]);
  });

  test('a second message on a thread with an active turn throws TurnActiveError', async () => {
    const harness = makeHarness(10);
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });

    await expect(harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'again' })).rejects.toBeInstanceOf(
      TurnActiveError,
    );
    await harness.idle();

    expect(seen.filter((e) => e.type === 'user.message')).toHaveLength(1);
  });

  test('two messages sent at the same instant to one thread start only one turn', async () => {
    const harness = makeHarness(5);
    const results = await Promise.allSettled([
      harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long one' }),
      harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long two' }),
    ]);
    await harness.idle();

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(seen.filter((e) => e.type === 'turn.started')).toHaveLength(1);
  });

  test('different threads run turns at the same time', async () => {
    const harness = makeHarness(5);
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long one' });
    await harness.sendMessage({ threadId: 'dm-b', botId: 'b', text: 'long two' });
    await harness.idle();

    const order = seen.filter((e) => e.type === 'text.delta').map((e) => e.threadId);
    const firstB = order.indexOf('dm-b');
    const lastA = order.lastIndexOf('dm-a');
    expect(firstB).toBeGreaterThan(-1);
    expect(firstB).toBeLessThan(lastA);
    expect(seen.filter((e) => e.type === 'turn.completed')).toHaveLength(2);
  });

  test('a driver failing midway yields turn.failed driver_error and keeps the delta already emitted', async () => {
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: '!error now' });
    await harness.idle();

    expect(types(seen)).toEqual(['user.message', 'turn.started', 'text.delta', 'turn.failed']);
    expect(seen[2]!.data).toEqual({ text: 'starting…' });
    expect(seen[3]!.data).toEqual({ code: 'driver_error', message: 'scripted failure' });
  });

  test('after a failure the same thread accepts a new message', async () => {
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: '!error' });
    await harness.idle();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();

    expect(types(seen).at(-1)).toBe('turn.completed');
  });

  test('cancelTurn yields turn.failed cancelled and returns true', async () => {
    const harness = makeHarness(10);
    const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });

    expect(harness.cancelTurn(turnId)).toBe(true);
    await harness.idle();

    const last = seen.at(-1)!;
    expect(last.type).toBe('turn.failed');
    expect(last.data).toMatchObject({ code: 'cancelled' });
    expect(types(seen)).not.toContain('turn.completed');
    expect(seen.filter((e) => e.type === 'text.delta').length).toBeLessThan(longReply.length);
  });

  test('after a cancel the same thread accepts a new message', async () => {
    const harness = makeHarness(10);
    const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });
    harness.cancelTurn(turnId);
    await harness.idle();

    await expect(harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' })).resolves.toBeDefined();
    await harness.idle();
  });

  test('cancelTurn on a finished or unknown turn returns false', async () => {
    const harness = makeHarness();
    const { turnId } = await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();

    expect(harness.cancelTurn(turnId)).toBe(false);
    expect(harness.cancelTurn('never-existed')).toBe(false);
  });

  test('a bus subscriber that throws does not take the turn down', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    bus.subscribe(() => {
      throw new Error('broken listener');
    });
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();

    expect(types(seen).at(-1)).toBe('turn.completed');
    consoleError.mockRestore();
  });

  test('if the disk fails mid-turn, subscribers still learn the turn failed and the thread is freed', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const harness = makeHarness();
    const realAppend = store.append.bind(store);
    let appends = 0;
    vi.spyOn(store, 'append').mockImplementation(async (e) => {
      appends += 1;
      if (appends > 3) throw new Error('disk full');
      return realAppend(e);
    });

    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello there' });
    await harness.idle();

    const last = seen.at(-1)!;
    expect(last.type).toBe('turn.failed');
    expect(last.data).toMatchObject({ code: 'driver_error' });

    vi.restoreAllMocks();
    await expect(harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' })).resolves.toBeDefined();
    await harness.idle();
    consoleError.mockRestore();
  });

  test('cancelAll stops every running turn', async () => {
    const harness = makeHarness(10);
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long one' });
    await harness.sendMessage({ threadId: 'dm-b', botId: 'b', text: 'long two' });

    harness.cancelAll();
    await harness.idle();

    const failed = seen.filter((e) => e.type === 'turn.failed');
    expect(failed).toHaveLength(2);
    expect(failed.every((e) => e.type === 'turn.failed' && e.data.code === 'cancelled')).toBe(true);
  });

  test('recoverInterrupted closes a turn the previous run left open', async () => {
    const first = makeHarness(10);
    const { turnId } = await first.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });
    // Simulate a crash: what is on disk stops at whatever was written so far.
    const onDisk = (await store.read('dm-a')).filter((e) => e.type !== 'turn.failed');
    first.cancelAll();
    await first.idle();
    await rm(join(root, 'threads', 'dm-a.ndjson'));
    for (const e of onDisk) await store.append(e);

    const second = makeHarness();
    expect(await second.recoverInterrupted()).toBe(1);

    const last = (await store.read('dm-a')).at(-1)!;
    expect(last).toMatchObject({ type: 'turn.failed', turnId, botId: 'a', data: { code: 'driver_error' } });
  });

  test('recoverInterrupted leaves finished threads alone and is safe to run twice', async () => {
    const harness = makeHarness();
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'hello' });
    await harness.idle();
    const before = await store.read('dm-a');

    expect(await harness.recoverInterrupted()).toBe(0);
    expect(await harness.recoverInterrupted()).toBe(0);
    expect(await store.read('dm-a')).toEqual(before);
  });

  test('recoverInterrupted does not touch a turn that is running right now', async () => {
    const harness = makeHarness(10);
    await harness.sendMessage({ threadId: 'dm-a', botId: 'a', text: 'long story' });

    expect(await harness.recoverInterrupted()).toBe(0);
    await harness.idle();

    expect(seen.at(-1)!.type).toBe('turn.completed');
  });

  test('listBots returns the configured bots', () => {
    expect(makeHarness().listBots()).toEqual(bots.map((bot) => ({ ...bot, mcpServers: [], internalTools: [] })));
  });

  test('idle resolves immediately when nothing is running', async () => {
    await expect(makeHarness().idle()).resolves.toBeUndefined();
  });
});

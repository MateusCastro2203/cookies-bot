import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventBus } from '../../src/core/bus.ts';
import { makeEvent, type CanonicalEvent } from '../../src/core/events.ts';
import { ThreadStore } from '../../src/core/store.ts';
import type { Driver, DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { EngineUnavailableError, fixedBots, Harness, type BotConfig } from '../../src/harness/harness.ts';

const bots: Omit<BotConfig, 'mcpServers' | 'internalTools'>[] = [
  { id: 'a', name: 'Bot A', instructions: '', model: 'eng/m' },
  { id: 'b', name: 'Bot B', instructions: '', model: 'eng/m' },
  { id: 'c', name: 'Bot C, other engine', instructions: '', model: 'other/m' },
];

/** Emits the given session refs and records which sessionRef each turn received. */
function sessionDriver(id: string, refsPerTurn: string[][]) {
  const received: (string | null)[] = [];
  const driver: Driver = {
    id,
    async probe() {
      return { installed: true, loggedIn: true, models: ['m'] };
    },
    async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
      const refs = refsPerTurn[received.length] ?? [];
      received.push(input.sessionRef);
      for (const sessionRef of refs) yield { type: 'session.ref', data: { sessionRef } };
      yield { type: 'text.done', data: { text: 'ok' } };
    },
  };
  return { driver, received };
}

let root: string;
let bus: EventBus;
let store: ThreadStore;
let seen: CanonicalEvent[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cookies-session-'));
  bus = new EventBus();
  store = new ThreadStore(root);
  seen = [];
  bus.subscribe((e) => seen.push(e));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function say(harness: Harness, botId: string, threadId = 'room') {
  await harness.sendMessage({ threadId, botId, text: 'hi' });
  await harness.idle();
}

describe('Harness engine sessions', () => {
  test('the first turn gets no session; the next gets the one the driver reported', async () => {
    const eng = sessionDriver('eng', [['s1'], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a');
    await say(harness, 'a');

    expect(eng.received).toEqual([null, 's1']);
  });

  test('session.ref is persisted and published with the engine of the turn', async () => {
    const eng = sessionDriver('eng', [['s1']]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a');

    const published = seen.find((e) => e.type === 'session.ref');
    expect(published).toMatchObject({ threadId: 'room', botId: 'a', data: { engine: 'eng', sessionRef: 's1' } });
    expect(published!.turnId).not.toBeNull();
    expect((await store.read('room')).filter((e) => e.type === 'session.ref')).toEqual([published]);
    expect(seen.at(-1)!.type).toBe('turn.completed');
  });

  test('another bot in the same thread does not inherit the session', async () => {
    const eng = sessionDriver('eng', [['s1'], ['s2'], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a');
    await say(harness, 'b');
    await say(harness, 'a');

    expect(eng.received).toEqual([null, null, 's1']);
  });

  test('a session from one engine is never handed to another', async () => {
    const eng = sessionDriver('eng', [['s1']]);
    const other = sessionDriver('other', [[]]);
    const first = new Harness({ bus, store, drivers: { eng: eng.driver, other: other.driver }, bots: fixedBots(bots) });
    await say(first, 'a');

    // Same bot id, now configured on a different engine.
    const moved: Omit<BotConfig, 'mcpServers' | 'internalTools'>[] = [{ id: 'a', name: 'Bot A', instructions: '', model: 'other/m' }];
    const second = new Harness({ bus, store, drivers: { eng: eng.driver, other: other.driver }, bots: fixedBots(moved) });
    await say(second, 'a');

    expect(other.received).toEqual([null]);
  });

  test('the same bot in another thread starts a new session', async () => {
    const eng = sessionDriver('eng', [['s1'], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a', 'room');
    await say(harness, 'a', 'other-room');

    expect(eng.received).toEqual([null, null]);
  });

  test('a new harness over the same store, as after a restart, still finds the session', async () => {
    const before = sessionDriver('eng', [['s1']]);
    await say(new Harness({ bus, store, drivers: { eng: before.driver }, bots: fixedBots(bots) }), 'a');

    const after = sessionDriver('eng', [[]]);
    await say(new Harness({ bus: new EventBus(), store: new ThreadStore(root), drivers: { eng: after.driver }, bots: fixedBots(bots) }), 'a');

    expect(after.received).toEqual(['s1']);
  });

  test('the thread file is read once to find the session, not on every turn', async () => {
    const eng = sessionDriver('eng', [['s1'], [], ['s3'], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });
    const read = vi.spyOn(store, 'read');

    for (let i = 0; i < 4; i += 1) await say(harness, 'a');

    expect(eng.received).toEqual([null, 's1', 's1', 's3']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('a driver that emits an invalid session fails the turn, and nothing invalid is stored or published', async () => {
    const eng = sessionDriver('eng', [['x'.repeat(201)], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a');

    expect(seen.some((e) => e.type === 'session.ref')).toBe(false);
    expect(seen.at(-1)).toMatchObject({ type: 'turn.failed', data: { code: 'driver_error' } });
    expect((seen.at(-1) as { data: { message: string } }).data.message).toContain('invalid session.ref');
    // What was seen live is exactly what a replay returns.
    expect(await store.read('room')).toEqual(seen);

    await say(harness, 'a');
    expect(eng.received).toEqual([null, null]);
    expect(seen.at(-1)!.type).toBe('turn.completed');
  });

  test('when a turn reports two sessions, the last one wins', async () => {
    const eng = sessionDriver('eng', [['s1', 's2'], []]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: fixedBots(bots) });

    await say(harness, 'a');
    await say(harness, 'a');

    expect(eng.received).toEqual([null, 's2']);
  });

  test('a session reported by a turn that later fails is still kept', async () => {
    const received: (string | null)[] = [];
    const driver: Driver = {
      id: 'eng',
      async probe() {
        return { installed: true, loggedIn: true, models: ['m'] };
      },
      async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
        received.push(input.sessionRef);
        if (received.length === 1) {
          yield { type: 'session.ref', data: { sessionRef: 's1' } };
          throw new Error('engine broke');
        }
        yield { type: 'text.done', data: { text: 'ok' } };
      },
    };
    const harness = new Harness({ bus, store, drivers: { eng: driver }, bots: fixedBots(bots) });

    await say(harness, 'a');
    await say(harness, 'a');

    expect(received).toEqual([null, 's1']);
  });
});

describe('Harness and the bot source', () => {
  function recordingDriver() {
    const inputs: TurnInput[] = [];
    const driver: Driver = {
      id: 'eng',
      async probe() {
        return { installed: true, loggedIn: true, models: ['m'] };
      },
      async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
        inputs.push(input);
        yield { type: 'text.done', data: { text: 'ok' } };
      },
    };
    return { driver, inputs };
  }
  const notes = { name: 'notes', command: '/bin/node', args: ['notes.mjs'], env: {} };

  test('a bot edited between turns answers with its new instructions and model', async () => {
    const { driver, inputs } = recordingDriver();
    let current: BotConfig = { id: 'a', name: 'A', instructions: 'old', model: 'eng/m', mcpServers: [], internalTools: [] };
    const source = { list: () => [current], get: (id: string) => (id === 'a' ? current : null) };
    const harness = new Harness({ bus, store, drivers: { eng: driver }, bots: source });

    await say(harness, 'a');
    current = { ...current, instructions: 'new', model: 'eng/big' };
    await say(harness, 'a');

    expect(inputs.map((i) => [i.systemPrompt, i.model])).toEqual([['old', 'm'], ['new', 'big']]);
  });

  test('a bot removed from the source is unknown on the next message', async () => {
    const { driver } = recordingDriver();
    let present = true;
    const bot: BotConfig = { id: 'a', name: 'A', instructions: '', model: 'eng/m', mcpServers: [], internalTools: [] };
    const source = { list: () => (present ? [bot] : []), get: (id: string) => (present && id === 'a' ? bot : null) };
    const harness = new Harness({ bus, store, drivers: { eng: driver }, bots: source });

    await say(harness, 'a');
    present = false;

    await expect(harness.sendMessage({ threadId: 'room', botId: 'a', text: 'hi' })).rejects.toThrow(/unknown bot/);
  });

  test('the MCP servers of the bot reach the driver; one missing from the catalog is skipped', async () => {
    const { driver, inputs } = recordingDriver();
    const harness = new Harness({
      bus,
      store,
      drivers: { eng: driver },
      bots: fixedBots([{ id: 'a', name: 'A', instructions: '', model: 'eng/m', mcpServers: ['notes', 'vanished'], internalTools: [] }]),
      mcpCatalog: { notes },
    });

    await say(harness, 'a');

    expect(inputs[0]!.mcpServers).toEqual([notes]);
    expect(seen.at(-1)!.type).toBe('turn.completed');
  });

  test('a server name that is an inherited object property is not treated as a catalog entry', async () => {
    const { driver, inputs } = recordingDriver();
    const harness = new Harness({
      bus,
      store,
      drivers: { eng: driver },
      bots: fixedBots([{ id: 'a', name: 'A', instructions: '', model: 'eng/m', mcpServers: ['constructor', 'toString'], internalTools: [] }]),
      mcpCatalog: { notes },
    });
    await say(harness, 'a');
    expect(inputs[0]!.mcpServers).toEqual([]);
  });

  test('without a catalog no bot gets any server', async () => {
    const { driver, inputs } = recordingDriver();
    const harness = new Harness({
      bus,
      store,
      drivers: { eng: driver },
      bots: fixedBots([{ id: 'a', name: 'A', instructions: '', model: 'eng/m', mcpServers: ['notes'], internalTools: [] }]),
    });
    await say(harness, 'a');
    expect(inputs[0]!.mcpServers).toEqual([]);
  });

  test('isBotBusy is true only while that bot has a turn running', async () => {
    let release: () => void = () => {};
    const driver: Driver = {
      id: 'eng',
      async probe() {
        return { installed: true, loggedIn: true, models: ['m'] };
      },
      async *runTurn(): AsyncGenerator<DriverOutput> {
        await new Promise<void>((resolve) => (release = resolve));
        yield { type: 'text.done', data: { text: 'ok' } };
      },
    };
    const harness = new Harness({ bus, store, drivers: { eng: driver }, bots: fixedBots(bots) });

    expect(harness.isBotBusy('a')).toBe(false);
    await harness.sendMessage({ threadId: 'room', botId: 'a', text: 'hi' });
    expect(harness.isBotBusy('a')).toBe(true);
    expect(harness.isBotBusy('b')).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await harness.idle();
    expect(harness.isBotBusy('a')).toBe(false);
  });
});

describe('Harness sessions and edited instructions', () => {
  // Measured on the claude CLI: a resumed session keeps the system prompt it was
  // created with and ignores a new one. So new instructions need a new session.
  function mutableBot(instructions: string) {
    let current: BotConfig = { id: 'a', name: 'A', instructions, model: 'eng/m', mcpServers: [], internalTools: [] };
    return {
      source: { list: () => [current], get: (id: string) => (id === 'a' ? current : null) },
      edit: (change: Partial<BotConfig>) => {
        current = { ...current, ...change };
      },
    };
  }

  test('after the instructions change, the next turn starts a new session', async () => {
    const eng = sessionDriver('eng', [['s1'], ['s1'], ['s2'], ['s2']]);
    const bot = mutableBot('old');
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: bot.source });

    await say(harness, 'a');
    await say(harness, 'a');
    bot.edit({ instructions: 'new' });
    await say(harness, 'a');
    await say(harness, 'a');

    expect(eng.received).toEqual([null, 's1', null, 's2']);
  });

  test('changing only the name, the model or the servers keeps the session', async () => {
    const eng = sessionDriver('eng', [['s1'], ['s1'], ['s1'], ['s1']]);
    const bot = mutableBot('same');
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: bot.source, mcpCatalog: {} });

    await say(harness, 'a');
    bot.edit({ name: 'Renamed' });
    await say(harness, 'a');
    bot.edit({ model: 'eng/big' });
    await say(harness, 'a');
    bot.edit({ mcpServers: ['notes'], internalTools: [] });
    await say(harness, 'a');

    expect(eng.received).toEqual([null, 's1', 's1', 's1']);
  });

  test('the instructions a session was created with survive a restart', async () => {
    const first = sessionDriver('eng', [['s1']]);
    const bot = mutableBot('old');
    await say(new Harness({ bus, store, drivers: { eng: first.driver }, bots: bot.source }), 'a');

    const same = sessionDriver('eng', [['s1']]);
    await say(new Harness({ bus, store, drivers: { eng: same.driver }, bots: bot.source }), 'a');
    expect(same.received).toEqual(['s1']);

    bot.edit({ instructions: 'new' });
    const edited = sessionDriver('eng', [['s2']]);
    await say(new Harness({ bus, store, drivers: { eng: edited.driver }, bots: bot.source }), 'a');
    expect(edited.received).toEqual([null]);
  });

  test('a session recorded before instructions were tracked is not resumed', async () => {
    await store.append(makeEvent('session.ref', { threadId: 'room', turnId: 't0', botId: 'a' }, { engine: 'eng', sessionRef: 'legacy' }));
    const eng = sessionDriver('eng', [['s1']]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: mutableBot('any').source });

    await say(harness, 'a');

    expect(eng.received).toEqual([null]);
  });

  test('the recorded session says which instructions it belongs to, without storing them', async () => {
    const eng = sessionDriver('eng', [['s1']]);
    const harness = new Harness({ bus, store, drivers: { eng: eng.driver }, bots: mutableBot('top secret instructions').source });
    await say(harness, 'a');

    const ref = seen.find((e) => e.type === 'session.ref')!;
    expect(ref.type === 'session.ref' && ref.data.instructionsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(ref)).not.toContain('top secret');
  });
});

describe('Harness: busy bots and missing engines', () => {
  const quick: Driver = {
    id: 'eng',
    async probe() {
      return { installed: true, loggedIn: true, models: ['m'] };
    },
    async *runTurn(): AsyncGenerator<DriverOutput> {
      yield { type: 'text.done', data: { text: 'ok' } };
    },
  };

  test('a bot is busy from the moment its message is accepted, not only once the turn is running', async () => {
    const harness = new Harness({ bus, store, drivers: { eng: quick }, bots: fixedBots(bots) });
    const sending = harness.sendMessage({ threadId: 'room', botId: 'a', text: 'hi' });
    expect(harness.isBotBusy('a')).toBe(true);
    expect(harness.isBotBusy('b')).toBe(false);
    await sending;
    await harness.idle();
    expect(harness.isBotBusy('a')).toBe(false);
  });

  test.each(['gone/model', 'constructor/x', 'eng/', 'nomodel'])('a bot on %j fails with EngineUnavailableError and writes nothing', async (model) => {
    const harness = new Harness({ bus, store, drivers: { eng: quick }, bots: fixedBots([{ id: 'a', name: 'A', instructions: '', model }]) });
    await expect(harness.sendMessage({ threadId: 'room', botId: 'a', text: 'hi' })).rejects.toBeInstanceOf(EngineUnavailableError);
    expect(await store.read('room')).toEqual([]);
    expect(harness.isBotBusy('a')).toBe(false);
  });
});

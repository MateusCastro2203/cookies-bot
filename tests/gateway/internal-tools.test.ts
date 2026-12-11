import { beforeEach, describe, expect, test } from 'vitest';
import { makeEvent, type CanonicalEvent } from '../../src/core/events.ts';
import { internalTools } from '../../src/gateway/internal-tools.ts';
import type { TurnGrant } from '../../src/gateway/tokens.ts';
import { fixedBots } from '../../src/harness/harness.ts';

const grant: TurnGrant = { threadId: 'dm-a', turnId: 't9', botId: 'a', rootTurnId: 't9', depth: 0, signal: new AbortController().signal };
const never = new AbortController().signal;
const bots = fixedBots([
  { id: 'a', name: 'Maestro', instructions: '', model: 'eng/m' },
  { id: 'b', name: 'Arquivista', instructions: '', model: 'eng/m' },
  { id: 'c', name: 'Biscoito', instructions: '', model: 'eng/m' },
]);

let delegated: { parent: TurnGrant; input: unknown; signal: AbortSignal | undefined }[];
let childAnswer: () => Promise<string>;
let histories: Record<string, CanonicalEvent[]>;

const tools = () =>
  internalTools({
    bots,
    harness: {
      async runChildTurn(parent, input, signal) {
        delegated.push({ parent, input, signal });
        return childAnswer();
      },
      async history(threadId) {
        return histories[threadId] ?? [];
      },
    },
  });

beforeEach(() => {
  delegated = [];
  childAnswer = async () => 'the note says Tuesday';
  histories = {};
});

describe('delegate', () => {
  test('its description names the bots that can be asked, never the bot itself', async () => {
    const spec = await tools().delegate.spec(grant);
    expect(spec.name).toBe('delegate');
    expect(spec.description).toContain('- b: Arquivista');
    expect(spec.description).toContain('- c: Biscoito');
    expect(spec.description).not.toContain('- a: Maestro');
    expect(spec.inputSchema).toMatchObject({
      type: 'object',
      required: ['bot', 'task'],
      properties: { bot: { type: 'string', enum: ['b', 'c'] }, task: { type: 'string' } },
    });
  });

  test('with no other bot the schema has no empty enum', async () => {
    const alone = internalTools({ bots: fixedBots([{ id: 'a', name: 'A', instructions: '', model: 'eng/m' }]), harness: tools() as never });
    const spec = await alone.delegate.spec(grant);
    expect((spec.inputSchema.properties as { bot: object }).bot).toEqual({ type: 'string' });
    expect(spec.description).toContain('no other bot');
  });

  test('runs the task as a child turn of the caller and returns its answer', async () => {
    const outcome = await tools().delegate.run(grant, { bot: 'b', task: 'what day?' }, never);
    expect(outcome).toEqual({ text: 'the note says Tuesday', isError: false });
    expect(delegated).toEqual([{ parent: grant, input: { botId: 'b', task: 'what day?' }, signal: never }]);
  });

  test('an answer with no text is said so, not returned empty', async () => {
    childAnswer = async () => '  ';
    expect(await tools().delegate.run(grant, { bot: 'b', task: 'x' }, never)).toEqual({ text: '(the bot answered with no text)', isError: false });
  });

  test.each([[null], ['text'], [{}], [{ bot: 'b' }], [{ bot: 1, task: 'x' }], [{ bot: 'b', task: 5 }], [[]]])(
    'arguments %j are refused without starting anything',
    async (args) => {
      const outcome = await tools().delegate.run(grant, args, never);
      expect(outcome).toEqual({ text: 'delegate needs { bot: string, task: string }', isError: true });
      expect(delegated).toEqual([]);
    },
  );

  test('a refused or failed delegation is an error the model can read', async () => {
    childAnswer = async () => {
      throw new Error('delegation is limited to 2 levels');
    };
    expect(await tools().delegate.run(grant, { bot: 'b', task: 'x' }, never)).toEqual({ text: 'delegation is limited to 2 levels', isError: true });
  });
});

describe('read_thread', () => {
  const user = (text: string) => makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text });
  const botTurn = (turnId: string, botId: string, text: string, done = true): CanonicalEvent[] => {
    const ctx = { threadId: 'dm-a', turnId, botId };
    return [
      makeEvent('turn.started', ctx, { engine: 'eng', model: 'm' }),
      makeEvent('text.done', ctx, { text }),
      ...(done ? [makeEvent('turn.completed', ctx, {})] : []),
    ];
  };

  test('takes no thread parameter', async () => {
    const spec = await tools().read_thread.spec(grant);
    expect(spec.name).toBe('read_thread');
    expect(spec.inputSchema).toEqual({ type: 'object', properties: {} });
  });

  test('returns the finished messages of the caller thread, naming who spoke', async () => {
    histories['dm-a'] = [user('hello'), ...botTurn('t1', 'a', 'hi there'), user('and now?'), ...botTurn('t9', 'a', 'thinking', false)];
    histories['dm-b'] = [makeEvent('user.message', { threadId: 'dm-b', turnId: null, botId: null }, { text: 'secret of another thread' })];

    const outcome = await tools().read_thread.run(grant, { threadId: 'dm-b' }, never);
    expect(outcome).toEqual({ text: 'User: hello\n\nMaestro: hi there\n\nUser: and now?', isError: false });
  });

  test('a bot that was deleted is named by its id', async () => {
    histories['dm-a'] = [...botTurn('t1', 'gone', 'old words')];
    expect((await tools().read_thread.run(grant, {}, never)).text).toBe('gone: old words');
  });

  test('an empty thread says so', async () => {
    expect(await tools().read_thread.run(grant, {}, never)).toEqual({ text: '(no finished messages yet)', isError: false });
  });

  test('only the last 50 messages, and at most 20 000 characters, newest kept', async () => {
    histories['dm-a'] = Array.from({ length: 60 }, (_, i) => user(`m${i}`));
    const many = (await tools().read_thread.run(grant, {}, never)).text;
    expect(many.startsWith('User: m10')).toBe(true);
    expect(many.endsWith('User: m59')).toBe(true);

    histories['dm-a'] = Array.from({ length: 10 }, (_, i) => user(`${i}${'x'.repeat(4_000)}`));
    const long = (await tools().read_thread.run(grant, {}, never)).text;
    expect(long.length).toBeLessThanOrEqual(20_000);
    expect(long.endsWith('x')).toBe(true);
    expect(long).toContain('User: 9x');
  });

  test('a history that cannot be read is an error result', async () => {
    const broken = internalTools({
      bots,
      harness: {
        runChildTurn: async () => '',
        history: async () => {
          throw new Error('disk gone');
        },
      },
    });
    expect(await broken.read_thread.run(grant, {}, never)).toEqual({ text: 'disk gone', isError: true });
  });
});

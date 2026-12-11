import { describe, expect, test } from 'vitest';
import { makeEvent, type CanonicalEvent, type EventContext } from '../../src/core/events.ts';
import { emptyThread, foldEvent, foldThread, type ThreadState } from '../../src/core/fold.ts';

const THREAD = 'dm-a';
const turn = (turnId: string): EventContext => ({ threadId: THREAD, turnId, botId: 'a' });
const userMessage = (text: string, threadId = THREAD) =>
  makeEvent('user.message', { threadId, turnId: null, botId: null }, { text });
const started = (turnId: string) => makeEvent('turn.started', turn(turnId), { engine: 'fake', model: 'fast' });
const delta = (turnId: string, text: string) => makeEvent('text.delta', turn(turnId), { text });
const done = (turnId: string, text: string) => makeEvent('text.done', turn(turnId), { text });
const usage = (turnId: string) => makeEvent('turn.usage', turn(turnId), { inputTokens: 2, outputTokens: 5 });
const completed = (turnId: string) => makeEvent('turn.completed', turn(turnId), {});
const failed = (turnId: string, code: 'cancelled' | 'driver_error', message = 'boom') =>
  makeEvent('turn.failed', turn(turnId), { code, message });

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !(value instanceof Set)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const fold = (events: CanonicalEvent[]) => foldThread(THREAD, events);

describe('foldEvent', () => {
  test('an empty thread has no messages and no active turn', () => {
    expect(emptyThread(THREAD)).toMatchObject({ threadId: THREAD, messages: [], activeTurnId: null });
  });

  test('user.message becomes a finished user message', () => {
    const e = userMessage('hello');
    expect(fold([e]).messages).toEqual([
      { id: e.id, role: 'user', botId: null, text: 'hello', status: 'done', error: null, usage: null, tools: [], parentTurnId: null, task: null },
    ]);
  });

  test('turn.started opens an empty streaming bot message and marks the active turn', () => {
    const state = fold([userMessage('hi'), started('t1')]);
    expect(state.messages[1]).toEqual({
      id: 't1',
      role: 'bot',
      botId: 'a',
      text: '',
      status: 'streaming',
      error: null,
      usage: null,
      tools: [],
      parentTurnId: null,
      task: null,
    });
    expect(state.activeTurnId).toBe('t1');
  });

  test('deltas accumulate on the message of their turn', () => {
    const state = fold([started('t1'), delta('t1', 'Hello'), delta('t1', ' world')]);
    expect(state.messages[0]!.text).toBe('Hello world');
    expect(state.messages[0]!.status).toBe('streaming');
  });

  test('text.done replaces the text with the final one', () => {
    const state = fold([started('t1'), delta('t1', 'Helo'), done('t1', 'Hello world')]);
    expect(state.messages[0]!.text).toBe('Hello world');
  });

  test('turn.usage fills in usage', () => {
    const state = fold([started('t1'), usage('t1')]);
    expect(state.messages[0]!.usage).toEqual({ inputTokens: 2, outputTokens: 5 });
  });

  test('turn.completed marks the message done and clears the active turn', () => {
    const state = fold([started('t1'), delta('t1', 'ok'), completed('t1')]);
    expect(state.messages[0]).toMatchObject({ status: 'done', text: 'ok', error: null });
    expect(state.activeTurnId).toBeNull();
  });

  test('turn.failed driver_error marks failed, keeps the message and the partial text', () => {
    const state = fold([started('t1'), delta('t1', 'starting…'), failed('t1', 'driver_error', 'scripted failure')]);
    expect(state.messages[0]).toMatchObject({ status: 'failed', text: 'starting…', error: 'scripted failure' });
    expect(state.activeTurnId).toBeNull();
  });

  test('turn.failed cancelled marks cancelled and keeps the partial text', () => {
    const state = fold([started('t1'), delta('t1', 'half'), failed('t1', 'cancelled')]);
    expect(state.messages[0]).toMatchObject({ status: 'cancelled', text: 'half', error: null });
    expect(state.activeTurnId).toBeNull();
  });

  test('an event whose id was already seen is ignored', () => {
    const d = delta('t1', 'once');
    const state = fold([started('t1'), d, d, d]);
    expect(state.messages[0]!.text).toBe('once');
  });

  test('a repeated user.message does not duplicate the message', () => {
    const e = userMessage('hello');
    expect(fold([e, e]).messages).toHaveLength(1);
  });

  test('an event from another thread is ignored', () => {
    const state = fold([userMessage('mine'), userMessage('not mine', 'dm-b')]);
    expect(state.messages.map((m) => m.text)).toEqual(['mine']);
  });

  test.each([
    ['text.delta', () => delta('ghost', 'x')],
    ['text.done', () => done('ghost', 'x')],
    ['turn.usage', () => usage('ghost')],
    ['turn.completed', () => completed('ghost')],
    ['turn.failed', () => failed('ghost', 'driver_error')],
  ])('%s for an unknown turn is ignored without throwing', (_name, make) => {
    const before = fold([started('t1'), delta('t1', 'ok')]);
    const after = foldEvent(before, make());
    expect(after.messages).toEqual(before.messages);
    expect(after.activeTurnId).toBe('t1');
  });

  test('a late delta after the turn ended does not change the finished message', () => {
    const state = fold([started('t1'), delta('t1', 'ok'), completed('t1'), delta('t1', ' late')]);
    expect(state.messages[0]).toMatchObject({ text: 'ok', status: 'done' });
  });

  test('foldEvent never mutates the state it receives', () => {
    const events = [userMessage('hi'), started('t1'), delta('t1', 'a'), usage('t1'), completed('t1')];
    let state: ThreadState = emptyThread(THREAD);
    for (const e of events) {
      deepFreeze(state);
      const sizeBefore = state.seenIds.size;
      const next = foldEvent(state, e);
      expect(state.seenIds.size).toBe(sizeBefore);
      expect(next).not.toBe(state);
      state = next;
    }
    expect(state.messages).toHaveLength(2);
  });

  test('an ignored event returns the very same state object', () => {
    const state = fold([userMessage('hi')]);
    expect(foldEvent(state, userMessage('other thread', 'dm-b'))).toBe(state);
  });
});

describe('foldThread', () => {
  test('folding the whole history equals folding event by event', () => {
    const events = [userMessage('hi'), started('t1'), delta('t1', 'a'), delta('t1', 'b'), done('t1', 'ab'), completed('t1')];
    let step = emptyThread(THREAD);
    for (const e of events) step = foldEvent(step, e);
    expect(fold(events)).toEqual(step);
  });

  test('two turns in a row yield four messages in order', () => {
    const state = fold([
      userMessage('one'),
      started('t1'),
      done('t1', 'reply one'),
      completed('t1'),
      userMessage('two'),
      started('t2'),
      done('t2', 'reply two'),
      completed('t2'),
    ]);
    expect(state.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'one'],
      ['bot', 'reply one'],
      ['user', 'two'],
      ['bot', 'reply two'],
    ]);
    expect(state.activeTurnId).toBeNull();
  });

  test('history followed by an overlapping live tail produces no duplicates', () => {
    const events = [userMessage('hi'), started('t1'), delta('t1', 'a'), delta('t1', 'b'), completed('t1')];
    const state = fold([...events, ...events.slice(2)]);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]!.text).toBe('ab');
  });

  test('a history cut before the turn ended leaves the message streaming', () => {
    const state = fold([userMessage('hi'), started('t1'), delta('t1', 'partial')]);
    expect(state.messages[1]).toMatchObject({ status: 'streaming', text: 'partial' });
    expect(state.activeTurnId).toBe('t1');
  });

  test('an empty history is an empty thread', () => {
    expect(fold([]).messages).toEqual([]);
  });
});

import { describe, expect, test } from 'vitest';
import { makeEvent, parseEvent, type CanonicalEvent } from '../../src/core/events.ts';
import { foldEvent, foldThread } from '../../src/core/fold.ts';

const root = { threadId: 'dm-a', turnId: 'root', botId: 'a' };
const child = { threadId: 'dm-a', turnId: 'child', botId: 'b' };
const rootStarted = makeEvent('turn.started', root, { engine: 'eng', model: 'm' });
const childStarted = makeEvent('turn.started', child, { engine: 'eng', model: 'm', parentTurnId: 'root', task: 'read the notes' });
const fold = (events: CanonicalEvent[]) => foldThread('dm-a', events);

describe('turn.started for a child turn', () => {
  test('survives a JSON round trip with parentTurnId and task', () => {
    expect(parseEvent(JSON.parse(JSON.stringify(childStarted)))).toEqual(childStarted);
  });

  test.each([
    ['a task over 4000 chars', { engine: 'eng', model: 'm', parentTurnId: 'root', task: 'x'.repeat(4_001) }],
    ['an empty parentTurnId', { engine: 'eng', model: 'm', parentTurnId: '' }],
    ['an unknown field', { engine: 'eng', model: 'm', parent: 'root' }],
  ])('rejects %s', (_name, data) => {
    expect(() => parseEvent({ ...childStarted, data })).toThrow();
  });
});

describe('folding child turns', () => {
  test('a root message has no parent and no task', () => {
    expect(fold([rootStarted]).messages[0]).toMatchObject({ parentTurnId: null, task: null });
  });

  test('a child turn becomes a message of the other bot, with its parent and task, and the root stays the active turn', () => {
    const state = fold([rootStarted, childStarted]);
    expect(state.messages[1]).toMatchObject({ id: 'child', botId: 'b', parentTurnId: 'root', task: 'read the notes', status: 'streaming' });
    expect(state.activeTurnId).toBe('root');
  });

  test('a child that ends does not end the root', () => {
    const state = fold([rootStarted, childStarted, makeEvent('text.done', child, { text: 'done' }), makeEvent('turn.completed', child, {})]);
    expect(state.messages[1]).toMatchObject({ status: 'done', text: 'done' });
    expect(state.messages[0]!.status).toBe('streaming');
    expect(state.activeTurnId).toBe('root');
  });

  test('a child that fails does not end the root either', () => {
    const state = fold([rootStarted, childStarted, makeEvent('turn.failed', child, { code: 'driver_error', message: 'x' })]);
    expect(state.messages[1]!.status).toBe('failed');
    expect(state.activeTurnId).toBe('root');
  });

  test.each([
    ['completes', makeEvent('turn.completed', root, {})],
    ['fails', makeEvent('turn.failed', root, { code: 'driver_error', message: 'x' })],
    ['is cancelled', makeEvent('turn.failed', root, { code: 'cancelled', message: 'x' })],
  ])('when the root %s, children still streaming are marked cancelled, at any depth', (_name, end) => {
    const grandchild = makeEvent('turn.started', { threadId: 'dm-a', turnId: 'grand', botId: 'c' }, { engine: 'eng', model: 'm', parentTurnId: 'child' });
    const state = fold([rootStarted, childStarted, grandchild, end]);
    expect(state.messages.slice(1).map((m) => m.status)).toEqual(['cancelled', 'cancelled']);
    expect(state.activeTurnId).toBeNull();
  });

  test('a finished child is left as it is when the root ends', () => {
    const state = fold([rootStarted, childStarted, makeEvent('turn.completed', child, {}), makeEvent('turn.completed', root, {})]);
    expect(state.messages.map((m) => m.status)).toEqual(['done', 'done']);
  });

  test('a child of another, later root is not touched by the first root ending', () => {
    const second = { threadId: 'dm-a', turnId: 'root2', botId: 'a' };
    const state = fold([
      rootStarted,
      makeEvent('turn.completed', root, {}),
      makeEvent('turn.started', second, { engine: 'eng', model: 'm' }),
      makeEvent('turn.started', { threadId: 'dm-a', turnId: 'c2', botId: 'b' }, { engine: 'eng', model: 'm', parentTurnId: 'root2' }),
    ]);
    expect(state.messages.at(-1)!.status).toBe('streaming');
    expect(state.activeTurnId).toBe('root2');
  });

  test('folding never changes the state it was given', () => {
    const before = fold([rootStarted, childStarted]);
    const snapshot = JSON.stringify(before.messages);
    foldEvent(before, makeEvent('turn.completed', root, {}));
    expect(JSON.stringify(before.messages)).toBe(snapshot);
  });
});

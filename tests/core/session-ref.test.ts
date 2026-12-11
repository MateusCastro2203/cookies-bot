import { describe, expect, test } from 'vitest';
import { makeEvent, parseEvent } from '../../src/core/events.ts';
import { emptyThread, foldEvent, foldThread } from '../../src/core/fold.ts';

const ctx = { threadId: 'dm-a', turnId: 't1', botId: 'a' };

describe('session.ref event', () => {
  test('survives a JSON round trip', () => {
    const event = makeEvent('session.ref', ctx, { engine: 'claude', sessionRef: 'abc-123' });
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  test('may carry the hash of the instructions the session was created with', () => {
    const event = makeEvent('session.ref', ctx, { engine: 'claude', sessionRef: 'abc', instructionsHash: '0123456789abcdef' });
    expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  test.each([
    ['empty instructionsHash', { engine: 'claude', sessionRef: 'abc', instructionsHash: '' }],
    ['instructionsHash over 64 chars', { engine: 'claude', sessionRef: 'abc', instructionsHash: 'x'.repeat(65) }],
    ['empty sessionRef', { engine: 'claude', sessionRef: '' }],
    ['empty engine', { engine: '', sessionRef: 'abc' }],
    ['sessionRef over 200 chars', { engine: 'claude', sessionRef: 'x'.repeat(201) }],
    ['missing engine', { sessionRef: 'abc' }],
  ])('rejects %s', (_name, data) => {
    const event = { ...makeEvent('session.ref', ctx, { engine: 'claude', sessionRef: 'abc' }), data };
    expect(() => parseEvent(event)).toThrow();
  });

  test('folding it returns the very same state, with no turn active', () => {
    const state = emptyThread('dm-a');
    expect(foldEvent(state, makeEvent('session.ref', ctx, { engine: 'claude', sessionRef: 'abc' }))).toBe(state);
  });

  test('folding it returns the very same state, with a turn active', () => {
    const state = foldThread('dm-a', [makeEvent('turn.started', ctx, { engine: 'claude', model: 'haiku' })]);
    const after = foldEvent(state, makeEvent('session.ref', ctx, { engine: 'claude', sessionRef: 'abc' }));
    expect(after).toBe(state);
    expect(after.messages[0]!.status).toBe('streaming');
  });
});

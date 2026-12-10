import { describe, expect, test } from 'vitest';
import { makeEvent, parseEvent, THREAD_ID_RE } from '../../src/core/events.ts';

const ctx = { threadId: 'dm-a', turnId: 't1', botId: 'a' };

describe('makeEvent', () => {
  test('fills in id, ts and context', () => {
    const e = makeEvent('text.delta', ctx, { text: 'hi' });
    expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(e.ts).toISOString()).toBe(e.ts);
    expect(e).toMatchObject({
      threadId: 'dm-a',
      turnId: 't1',
      botId: 'a',
      type: 'text.delta',
      data: { text: 'hi' },
    });
  });

  test('two events never share an id', () => {
    const a = makeEvent('turn.completed', ctx, {});
    const b = makeEvent('turn.completed', ctx, {});
    expect(a.id).not.toBe(b.id);
  });
});

describe('parseEvent', () => {
  test('returns the same event after a JSON round trip', () => {
    const e = makeEvent('turn.failed', ctx, { code: 'driver_error', message: 'it broke' });
    expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
  });

  test('accepts user.message with no turn and no bot', () => {
    const e = makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text: 'hi' });
    expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
  });

  const base = { id: 'x', ts: new Date().toISOString(), threadId: 'dm-a', turnId: 't1', botId: 'a' };

  test.each([
    { type: 'unknown.type', data: {} },
    { type: 'text.delta', data: {} },
    { type: 'text.delta' },
    { type: 'turn.failed', data: { code: 'x', message: '' } },
    { type: 'turn.usage', data: { inputTokens: '3', outputTokens: 1 } },
  ])('rejects %j', (partial) => {
    expect(() => parseEvent({ ...base, ...partial })).toThrow();
  });

  test.each([null, undefined, 'text', 42, []])('rejects %j, which is not even an event object', (raw) => {
    expect(() => parseEvent(raw)).toThrow();
  });

  test('rejects an event with an invalid threadId', () => {
    expect(() => parseEvent({ ...base, threadId: '../x', type: 'turn.completed', data: {} })).toThrow();
  });
});

describe('THREAD_ID_RE', () => {
  test.each(['dm-a', 'a', 'a1-b2', '9x', 'a'.repeat(64)])('accepts %s', (id) => {
    expect(THREAD_ID_RE.test(id)).toBe(true);
  });

  test.each(['', '../x', 'A', 'a/b', '-a', 'a b', 'a.b', 'a'.repeat(65)])('rejects %j', (id) => {
    expect(THREAD_ID_RE.test(id)).toBe(false);
  });
});

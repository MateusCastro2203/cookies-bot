import { describe, expect, test } from 'vitest';
import { makeEvent, parseEvent, THREAD_ID_RE } from '../../src/core/events.ts';

const ctx = { threadId: 'dm-a', turnId: 't1', botId: 'a' };

describe('makeEvent', () => {
  test('preenche id, ts e contexto', () => {
    const e = makeEvent('text.delta', ctx, { text: 'oi' });
    expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(e.ts).toISOString()).toBe(e.ts);
    expect(e).toMatchObject({
      threadId: 'dm-a',
      turnId: 't1',
      botId: 'a',
      type: 'text.delta',
      data: { text: 'oi' },
    });
  });

  test('dois eventos nunca têm o mesmo id', () => {
    const a = makeEvent('turn.completed', ctx, {});
    const b = makeEvent('turn.completed', ctx, {});
    expect(a.id).not.toBe(b.id);
  });
});

describe('parseEvent', () => {
  test('devolve o mesmo evento depois de passar por JSON', () => {
    const e = makeEvent('turn.failed', ctx, { code: 'driver_error', message: 'quebrou' });
    expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
  });

  test('aceita user.message sem turno nem bot', () => {
    const e = makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text: 'oi' });
    expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
  });

  const base = { id: 'x', ts: new Date().toISOString(), threadId: 'dm-a', turnId: 't1', botId: 'a' };

  test.each([
    { type: 'tipo.inexistente', data: {} },
    { type: 'text.delta', data: {} },
    { type: 'text.delta' },
    { type: 'turn.failed', data: { code: 'x', message: '' } },
    { type: 'turn.usage', data: { inputTokens: '3', outputTokens: 1 } },
  ])('recusa %j', (parcial) => {
    expect(() => parseEvent({ ...base, ...parcial })).toThrow();
  });

  test.each([null, undefined, 'texto', 42, []])('recusa %j que nem é objeto de evento', (raw) => {
    expect(() => parseEvent(raw)).toThrow();
  });

  test('recusa evento com threadId inválido', () => {
    expect(() => parseEvent({ ...base, threadId: '../x', type: 'turn.completed', data: {} })).toThrow();
  });
});

describe('THREAD_ID_RE', () => {
  test.each(['dm-a', 'a', 'a1-b2', '9x', 'a'.repeat(64)])('aceita %s', (id) => {
    expect(THREAD_ID_RE.test(id)).toBe(true);
  });

  test.each(['', '../x', 'A', 'a/b', '-a', 'a b', 'a.b', 'a'.repeat(65)])('recusa %j', (id) => {
    expect(THREAD_ID_RE.test(id)).toBe(false);
  });
});

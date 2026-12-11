import { describe, expect, test } from 'vitest';
import { makeEvent, parseEvent, type CanonicalEvent } from '../../src/core/events.ts';
import { emptyThread, foldEvent, foldThread } from '../../src/core/fold.ts';

const ctx = { threadId: 'dm-a', turnId: 't1', botId: 'a' };
const started = makeEvent('turn.started', ctx, { engine: 'claude', model: 'haiku' });
const requested = (toolId: string, name = 'notes · read_note') =>
  makeEvent('tool.requested', ctx, { toolId, name, input: '{"name":"segunda.md"}' });
const result = (toolId: string, ok: boolean) => makeEvent('tool.result', ctx, { toolId, ok, preview: 'text' });

describe('tool events', () => {
  test('survive a JSON round trip', () => {
    for (const event of [requested('u1'), result('u1', true)]) {
      expect(parseEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
  });

  test.each([
    ['empty toolId', { ...requested('u1'), data: { toolId: '', name: 'n', input: '{}' } }],
    ['empty name', { ...requested('u1'), data: { toolId: 'u1', name: '', input: '{}' } }],
    ['input over 2000 chars', { ...requested('u1'), data: { toolId: 'u1', name: 'n', input: 'x'.repeat(2001) } }],
    ['toolId over 200 chars', { ...requested('u1'), data: { toolId: 'x'.repeat(201), name: 'n', input: '{}' } }],
    ['preview over 500 chars', { ...result('u1', true), data: { toolId: 'u1', ok: true, preview: 'x'.repeat(501) } }],
    ['ok that is not a boolean', { ...result('u1', true), data: { toolId: 'u1', ok: 'yes', preview: '' } }],
  ])('rejects %s', (_name, event) => {
    expect(() => parseEvent(event)).toThrow();
  });
});

describe('folding tool events', () => {
  const tools = (events: CanonicalEvent[]) => foldThread('dm-a', events).messages.at(-1)!.tools;

  test('every message has a tools list, empty by default', () => {
    const state = foldThread('dm-a', [
      makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text: 'hi' }),
      started,
    ]);
    expect(state.messages.map((m) => m.tools)).toEqual([[], []]);
  });

  test('a requested tool shows as running', () => {
    expect(tools([started, requested('u1')])).toEqual([{ id: 'u1', name: 'notes · read_note', status: 'running' }]);
  });

  test('a result marks it ok or error', () => {
    expect(tools([started, requested('u1'), requested('u2'), result('u1', true), result('u2', false)])).toEqual([
      { id: 'u1', name: 'notes · read_note', status: 'ok' },
      { id: 'u2', name: 'notes · read_note', status: 'error' },
    ]);
  });

  test('the same toolId requested twice appears once', () => {
    expect(tools([started, requested('u1'), requested('u1')])).toHaveLength(1);
  });

  test('a result for an unknown tool changes nothing', () => {
    const state = foldThread('dm-a', [started]);
    expect(foldEvent(state, result('nope', true))).toBe(state);
  });

  test.each([
    ['turn.completed', makeEvent('turn.completed', ctx, {})],
    ['turn.failed', makeEvent('turn.failed', ctx, { code: 'driver_error', message: 'x' })],
    ['a cancelled turn', makeEvent('turn.failed', ctx, { code: 'cancelled', message: 'x' })],
  ])('%s turns a still-running tool into an error and keeps finished ones', (_name, end) => {
    expect(tools([started, requested('u1'), requested('u2'), result('u1', true), end])).toEqual([
      { id: 'u1', name: 'notes · read_note', status: 'ok' },
      { id: 'u2', name: 'notes · read_note', status: 'error' },
    ]);
  });

  test('tool events for an unknown or finished turn return the same state', () => {
    const empty = emptyThread('dm-a');
    expect(foldEvent(empty, requested('u1'))).toBe(empty);
    const finished = foldThread('dm-a', [started, makeEvent('turn.completed', ctx, {})]);
    expect(foldEvent(finished, requested('u1'))).toBe(finished);
    expect(foldEvent(finished, result('u1', true))).toBe(finished);
  });

  test('folding never changes the state it was given', () => {
    const before = foldThread('dm-a', [started, requested('u1')]);
    const snapshot = JSON.stringify(before.messages);
    foldEvent(before, result('u1', true));
    foldEvent(before, requested('u2'));
    expect(JSON.stringify(before.messages)).toBe(snapshot);
  });
});

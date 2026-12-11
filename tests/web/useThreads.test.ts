// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { makeEvent, type CanonicalEvent } from '../../src/core/events.ts';
import type { BotConfig } from '../../src/harness/harness.ts';
import { ApiError, type Api, type ConnectionStatus } from '../../web/src/api.ts';
import { threadIdFor, useThreads } from '../../web/src/useThreads.ts';

const bots: BotConfig[] = [
  { id: 'a', name: 'Bot A', instructions: '', model: 'fake/fast', mcpServers: [] },
  { id: 'b', name: 'Bot B', instructions: '', model: 'fake/careful', mcpServers: [] },
];

const ctx = { threadId: 'dm-a', turnId: 't1', botId: 'a' };
const userMessage = makeEvent('user.message', { threadId: 'dm-a', turnId: null, botId: null }, { text: 'hi' });
const started = makeEvent('turn.started', ctx, { engine: 'fake', model: 'fast' });
const delta = makeEvent('text.delta', ctx, { text: 'Hello' });
const completed = makeEvent('turn.completed', ctx, {});

function fakeApi(histories: Record<string, CanonicalEvent[]> = {}) {
  const calls: string[] = [];
  let onEvent: (e: CanonicalEvent) => void = () => {};
  let onStatus: (s: ConnectionStatus) => void = () => {};
  let sendError: ApiError | null = null;
  const api: Api = {
    async listBots() {
      calls.push('listBots');
      return bots;
    },
    async history(threadId) {
      calls.push(`history:${threadId}`);
      return histories[threadId] ?? [];
    },
    async send(threadId, botId, text) {
      calls.push(`send:${threadId}:${botId}:${text}`);
      if (sendError) throw sendError;
      return { turnId: 't1' };
    },
    async cancel(turnId) {
      calls.push(`cancel:${turnId}`);
      return true;
    },
    subscribe(eventHandler, statusHandler) {
      calls.push('subscribe');
      onEvent = eventHandler;
      onStatus = statusHandler;
      return () => calls.push('unsubscribe');
    },
  };
  return {
    api,
    calls,
    emit: (e: CanonicalEvent) => act(() => onEvent(e)),
    status: (s: ConnectionStatus) => act(() => onStatus(s)),
    failSendWith: (error: ApiError) => {
      sendError = error;
    },
  };
}

describe('useThreads', () => {
  test('threadIdFor builds the direct-message thread id', () => {
    expect(threadIdFor('biscoito')).toBe('dm-biscoito');
  });

  test('subscribes before fetching any history', async () => {
    const fake = fakeApi();
    renderHook(() => useThreads(fake.api));
    fake.status('connected');

    await waitFor(() => expect(fake.calls).toContain('history:dm-b'));
    expect(fake.calls.indexOf('subscribe')).toBeLessThan(fake.calls.indexOf('listBots'));
    expect(fake.calls.indexOf('subscribe')).toBeLessThan(fake.calls.indexOf('history:dm-a'));
  });

  test('starts as connecting and exposes the bots once connected', async () => {
    const fake = fakeApi();
    const { result } = renderHook(() => useThreads(fake.api));
    expect(result.current.status).toBe('connecting');
    expect(result.current.bots).toEqual([]);

    fake.status('connected');
    await waitFor(() => expect(result.current.bots).toEqual(bots));
    expect(result.current.status).toBe('connected');
  });

  test('history is folded into the thread state', async () => {
    const fake = fakeApi({ 'dm-a': [userMessage, started, delta, completed] });
    const { result } = renderHook(() => useThreads(fake.api));
    fake.status('connected');

    await waitFor(() => expect(result.current.threads['dm-a']?.messages).toHaveLength(2));
    expect(result.current.threads['dm-a']!.messages[1]).toMatchObject({ text: 'Hello', status: 'done' });
  });

  test('an event arriving through SSE and through history shows up once', async () => {
    const fake = fakeApi({ 'dm-a': [userMessage, started, delta] });
    const { result } = renderHook(() => useThreads(fake.api));
    fake.emit(userMessage);
    fake.emit(started);
    fake.emit(delta);
    fake.status('connected');

    await waitFor(() => expect(fake.calls).toContain('history:dm-a'));
    await waitFor(() => expect(result.current.threads['dm-a']?.messages).toHaveLength(2));
    fake.emit(delta);

    expect(result.current.threads['dm-a']!.messages).toHaveLength(2);
    expect(result.current.threads['dm-a']!.messages[1]!.text).toBe('Hello');
  });

  test('a live event for a thread with no state yet creates it', () => {
    const fake = fakeApi();
    const { result } = renderHook(() => useThreads(fake.api));
    fake.emit(userMessage);
    expect(result.current.threads['dm-a']!.messages[0]).toMatchObject({ role: 'user', text: 'hi' });
  });

  test('after reconnecting it fetches the history again', async () => {
    const fake = fakeApi();
    const { result } = renderHook(() => useThreads(fake.api));
    fake.status('connected');
    await waitFor(() => expect(fake.calls.filter((c) => c === 'history:dm-a')).toHaveLength(1));

    fake.status('reconnecting');
    expect(result.current.status).toBe('reconnecting');
    fake.status('connected');

    await waitFor(() => expect(fake.calls.filter((c) => c === 'history:dm-a')).toHaveLength(2));
  });

  test('send forwards to the api using the bot thread', async () => {
    const fake = fakeApi();
    const { result } = renderHook(() => useThreads(fake.api));
    await act(() => result.current.send('a', 'hello'));
    expect(fake.calls).toContain('send:dm-a:a:hello');
  });

  test('send rejects with the ApiError so the composer can keep the text', async () => {
    const fake = fakeApi();
    fake.failSendWith(new ApiError('turn_active', 409));
    const { result } = renderHook(() => useThreads(fake.api));
    await expect(result.current.send('a', 'hello')).rejects.toMatchObject({ code: 'turn_active' });
  });

  test('unmounting cancels the subscription', () => {
    const fake = fakeApi();
    const { unmount } = renderHook(() => useThreads(fake.api));
    unmount();
    expect(fake.calls).toContain('unsubscribe');
  });
});

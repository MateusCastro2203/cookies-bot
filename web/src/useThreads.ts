// Holds one folded ThreadState per conversation and keeps it in sync with the core.
//
// Order matters: the stream is opened first, and history is fetched only after
// the core confirms the subscription. Events that arrive both ways are applied
// once, because foldEvent ignores an id it has already seen.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalEvent } from '../../src/core/events.ts';
import { emptyThread, foldEvent, type ThreadState } from '../../src/core/fold.ts';
import type { BotConfig } from '../../src/harness/harness.ts';
import type { Api, ConnectionStatus } from './api.ts';

export type Threads = Record<string, ThreadState>;

/** Stage 2 has one direct-message thread per bot. */
export function threadIdFor(botId: string): string {
  return `dm-${botId}`;
}

function applyEvents(threads: Threads, events: CanonicalEvent[]): Threads {
  let next = threads;
  for (const event of events) {
    const before = next[event.threadId] ?? emptyThread(event.threadId);
    const after = foldEvent(before, event);
    if (after !== next[event.threadId]) next = { ...next, [event.threadId]: after };
  }
  return next;
}

export function useThreads(api: Api): {
  bots: BotConfig[];
  threads: Threads;
  status: ConnectionStatus;
  /** False until the bot list arrived once: tells "still loading" from "there are no bots". */
  loaded: boolean;
  /** Fetches the bot list and histories again, e.g. after a bot was created or deleted. */
  reload: () => Promise<void>;
  send: (botId: string, text: string) => Promise<void>;
  cancel: (turnId: string) => Promise<void>;
} {
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [threads, setThreads] = useState<Threads>({});
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [loaded, setLoaded] = useState(false);
  const alive = useRef(true);

  const reload = useCallback(async () => {
    try {
      const loadedBots = await api.listBots();
      if (!alive.current) return;
      setBots(loadedBots);
      setLoaded(true);
      const histories = await Promise.all(loadedBots.map((bot) => api.history(threadIdFor(bot.id))));
      if (!alive.current) return;
      setThreads((current) => applyEvents(current, histories.flat()));
    } catch {
      // The stream reports the connection state; the next reconnect loads again.
    }
  }, [api]);

  useEffect(() => {
    alive.current = true;

    const stop = api.subscribe(
      (event) => setThreads((current) => applyEvents(current, [event])),
      (next) => {
        setStatus(next);
        // Also runs after every reconnect: whatever happened while the stream
        // was down is recovered from the history.
        if (next === 'connected') void reload();
      },
    );

    return () => {
      alive.current = false;
      stop();
    };
  }, [api, reload]);

  const send = useCallback(
    async (botId: string, text: string) => {
      await api.send(threadIdFor(botId), botId, text);
    },
    [api],
  );

  const cancel = useCallback(
    async (turnId: string) => {
      await api.cancel(turnId);
    },
    [api],
  );

  return { bots, threads, status, loaded, reload, send, cancel };
}

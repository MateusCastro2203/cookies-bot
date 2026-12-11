// Client of the core's HTTP API.
// The window has no agent logic: it sends commands here and folds the events
// that come back through the SSE stream.

import type { CanonicalEvent } from '../../src/core/events.ts';
import type { BotConfig } from '../../src/harness/harness.ts';
import type { BotInput } from '../../src/registry/registry.ts';

export type EngineInfo = { id: string; installed: boolean; loggedIn: boolean; models: string[] };
export type McpServerInfo = { name: string; description: { pt: string; en: string } };

export type ApiConfig = { apiBase: string; token: string };
export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000];

/** `code` is the stable error code the core answers with, or `network` / `internal`. */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** For `invalid_bot`: which field the core refused. */
  readonly field: string | null;

  constructor(code: string, status: number, field: string | null = null) {
    super(code);
    this.field = field;
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export type Api = {
  listBots(): Promise<BotConfig[]>;
  createBot(input: BotInput): Promise<BotConfig>;
  updateBot(id: string, input: BotInput): Promise<BotConfig>;
  deleteBot(id: string): Promise<void>;
  listEngines(): Promise<EngineInfo[]>;
  listMcpServers(): Promise<McpServerInfo[]>;
  /** Tools of the core itself that a bot can be given (delegate, read_thread). */
  listInternalTools(): Promise<string[]>;
  history(threadId: string): Promise<CanonicalEvent[]>;
  send(threadId: string, botId: string, text: string): Promise<{ turnId: string }>;
  cancel(turnId: string): Promise<boolean>;
  /** Opens the event stream and keeps it open, reconnecting as needed. Returns the stop function. */
  subscribe(onEvent: (e: CanonicalEvent) => void, onStatus: (s: ConnectionStatus) => void): () => void;
};

/** Splits what arrived so far into complete SSE events, returning the unfinished tail. */
export function parseSseChunk(buffer: string): { events: unknown[]; rest: string } {
  const frames = buffer.split('\n\n');
  const rest = frames.pop() ?? '';
  const events: unknown[] = [];
  for (const frame of frames) {
    if (!frame.startsWith('data: ')) continue;
    try {
      events.push(JSON.parse(frame.slice('data: '.length)));
    } catch {
      // Not JSON: nothing the window can use.
    }
  }
  return { events, rest };
}

function looksLikeEvent(value: unknown): value is CanonicalEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

export function createApi(cfg: ApiConfig, fetchImpl: typeof fetch = fetch): Api {
  const authHeader = { Authorization: `Bearer ${cfg.token}` };

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(cfg.apiBase + path, {
        ...init,
        headers: { ...authHeader, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      });
    } catch {
      throw new ApiError('network', 0);
    }
    const body = (await response.json().catch(() => null)) as { error?: unknown; field?: unknown } | null;
    if (!response.ok) {
      throw new ApiError(
        typeof body?.error === 'string' ? body.error : 'internal',
        response.status,
        typeof body?.field === 'string' ? body.field : null,
      );
    }
    if (body === null) throw new ApiError('internal', response.status);
    return body as T;
  }

  return {
    async listBots() {
      return (await request<{ bots: BotConfig[] }>('/bots')).bots;
    },

    async createBot(input) {
      return (await request<{ bot: BotConfig }>('/bots', { method: 'POST', body: JSON.stringify(input) })).bot;
    },

    async updateBot(id, input) {
      const path = `/bots/${encodeURIComponent(id)}`;
      return (await request<{ bot: BotConfig }>(path, { method: 'PUT', body: JSON.stringify(input) })).bot;
    },

    async deleteBot(id) {
      await request<{ deleted: boolean }>(`/bots/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async listEngines() {
      return (await request<{ engines: EngineInfo[] }>('/engines')).engines;
    },

    async listMcpServers() {
      return (await request<{ servers: McpServerInfo[] }>('/mcp-servers')).servers;
    },

    async listInternalTools() {
      return (await request<{ tools: string[] }>('/internal-tools')).tools;
    },

    async history(threadId) {
      const path = `/threads/${encodeURIComponent(threadId)}/events`;
      return (await request<{ events: CanonicalEvent[] }>(path)).events;
    },

    send(threadId, botId, text) {
      return request<{ turnId: string }>(`/threads/${encodeURIComponent(threadId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ botId, text }),
      });
    },

    async cancel(turnId) {
      const path = `/turns/${encodeURIComponent(turnId)}/cancel`;
      return (await request<{ cancelled: boolean }>(path, { method: 'POST', body: '{}' })).cancelled;
    },

    subscribe(onEvent, onStatus) {
      // fetch + stream reader instead of EventSource: EventSource cannot send
      // the Authorization header.
      const controller = new AbortController();
      let stopped = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let failures = 0;

      async function connect(): Promise<void> {
        try {
          const response = await fetchImpl(`${cfg.apiBase}/events`, {
            headers: authHeader,
            signal: controller.signal,
          });
          if (!response.ok || !response.body) throw new Error(`stream refused: ${response.status}`);

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let announced = false;
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            // The first bytes are the core confirming the subscription is live.
            if (!announced) {
              announced = true;
              failures = 0;
              onStatus('connected');
            }
            const parsed = parseSseChunk(buffer + decoder.decode(value, { stream: true }));
            buffer = parsed.rest;
            for (const event of parsed.events) if (looksLikeEvent(event)) onEvent(event);
          }
        } catch {
          // Falls through to the retry below.
        }
        if (stopped) return;

        onStatus('reconnecting');
        const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!;
        failures += 1;
        retryTimer = setTimeout(() => void connect(), delay);
      }

      void connect();

      return () => {
        stopped = true;
        if (retryTimer !== null) clearTimeout(retryTimer);
        controller.abort();
      };
    },
  };
}

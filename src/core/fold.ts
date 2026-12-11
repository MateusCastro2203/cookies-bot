// Fold: turns a list of events into the state a screen can draw.
// The state of a conversation is never stored; it is computed. The same pure
// function runs over the history read from disk and over the live stream, so
// both always agree.
//
// This file must stay free of Node imports: the window bundles it too.

import type { CanonicalEvent } from './events.ts';

export type ToolCall = { id: string; name: string; status: 'running' | 'ok' | 'error' };

export type Message = {
  /** Id of the `user.message` event, or the turnId for a bot message. */
  id: string;
  role: 'user' | 'bot';
  botId: string | null;
  text: string;
  status: 'streaming' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  /** Tools the bot called during this message, in order. Always empty for a user message. */
  tools: ToolCall[];
  /** For a child turn: the turn that delegated to it, and the task it was given. */
  parentTurnId: string | null;
  task: string | null;
};

export type ThreadState = {
  threadId: string;
  messages: Message[];
  activeTurnId: string | null;
  /** Ids of every event already applied; makes folding the same event twice harmless. */
  seenIds: ReadonlySet<string>;
};

export function emptyThread(threadId: string): ThreadState {
  return { threadId, messages: [], activeTurnId: null, seenIds: new Set() };
}

/** Returns a new state with `change` applied to the still-streaming message of `turnId`. */
function updateStreaming(
  state: ThreadState,
  turnId: string | null,
  change: (message: Message) => Message,
): Message[] | null {
  const index = state.messages.findIndex(
    (m) => m.role === 'bot' && m.id === turnId && m.status === 'streaming',
  );
  if (index < 0) return null;
  const messages = state.messages.slice();
  messages[index] = change(messages[index]!);
  return messages;
}

/** A turn that ended cannot have a tool still running: whatever had no result did not finish. */
function closeTools(tools: ToolCall[]): ToolCall[] {
  return tools.some((t) => t.status === 'running')
    ? tools.map((t) => (t.status === 'running' ? { ...t, status: 'error' } : t))
    : tools;
}

/** A root turn that ended cannot have a child still running: whatever is left streaming under it was cut off. */
function cancelDescendants(messages: Message[], rootTurnId: string | null): Message[] {
  if (rootTurnId === null) return messages;
  const family = new Set([rootTurnId]);
  let changed = false;
  const next = messages.map((m) => {
    if (m.parentTurnId === null || !family.has(m.parentTurnId)) return m;
    family.add(m.id);
    if (m.status !== 'streaming') return m;
    changed = true;
    return { ...m, status: 'cancelled' as const, tools: closeTools(m.tools) };
  });
  return changed ? next : messages;
}

/**
 * Pure: never changes `state`. An event that does not apply (other thread,
 * already seen, unknown or finished turn) returns the same object back.
 */
export function foldEvent(state: ThreadState, e: CanonicalEvent): ThreadState {
  if (e.threadId !== state.threadId || state.seenIds.has(e.id)) return state;

  let messages: Message[] | null;
  let activeTurnId = state.activeTurnId;

  switch (e.type) {
    case 'user.message':
      messages = [
        ...state.messages,
        { id: e.id, role: 'user', botId: null, text: e.data.text, status: 'done', error: null, usage: null, tools: [], parentTurnId: null, task: null },
      ];
      break;

    case 'turn.started':
      if (e.turnId === null) return state;
      messages = [
        ...state.messages,
        {
          id: e.turnId,
          role: 'bot',
          botId: e.botId,
          text: '',
          status: 'streaming',
          error: null,
          usage: null,
          tools: [],
          parentTurnId: e.data.parentTurnId ?? null,
          task: e.data.task ?? null,
        },
      ];
      // The thread's active turn is the root one: a child runs inside it.
      if (e.data.parentTurnId === undefined) activeTurnId = e.turnId;
      break;

    case 'text.delta':
      messages = updateStreaming(state, e.turnId, (m) => ({ ...m, text: m.text + e.data.text }));
      break;

    case 'text.done':
      messages = updateStreaming(state, e.turnId, (m) => ({ ...m, text: e.data.text }));
      break;

    case 'turn.usage':
      messages = updateStreaming(state, e.turnId, (m) => ({ ...m, usage: { ...e.data } }));
      break;

    case 'turn.completed':
      messages = updateStreaming(state, e.turnId, (m) => ({ ...m, status: 'done', tools: closeTools(m.tools) }));
      break;

    case 'turn.failed':
      messages = updateStreaming(state, e.turnId, (m) =>
        e.data.code === 'cancelled'
          ? { ...m, status: 'cancelled', tools: closeTools(m.tools) }
          : { ...m, status: 'failed', error: e.data.message, tools: closeTools(m.tools) },
      );
      break;

    case 'tool.requested': {
      const { toolId, name } = e.data;
      messages = updateStreaming(state, e.turnId, (m) =>
        m.tools.some((t) => t.id === toolId) ? m : { ...m, tools: [...m.tools, { id: toolId, name, status: 'running' }] },
      );
      break;
    }

    case 'tool.result': {
      const { toolId, ok } = e.data;
      const known = state.messages.some(
        (m) => m.id === e.turnId && m.status === 'streaming' && m.tools.some((t) => t.id === toolId),
      );
      if (!known) return state;
      messages = updateStreaming(state, e.turnId, (m) => ({
        ...m,
        tools: m.tools.map((t) => (t.id === toolId ? { ...t, status: ok ? 'ok' : 'error' } : t)),
      }));
      break;
    }

    case 'session.ref':
      // Bookkeeping for the harness; nothing on screen changes.
      return state;
  }

  if (messages === null) return state;

  const ended = e.type === 'turn.completed' || e.type === 'turn.failed';
  if (ended && activeTurnId === e.turnId) {
    activeTurnId = null;
    messages = cancelDescendants(messages, e.turnId);
  }

  return {
    threadId: state.threadId,
    messages,
    activeTurnId,
    seenIds: new Set(state.seenIds).add(e.id),
  };
}

export function foldThread(threadId: string, events: CanonicalEvent[]): ThreadState {
  return events.reduce(foldEvent, emptyThread(threadId));
}

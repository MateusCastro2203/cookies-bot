// Internal tools: things the core itself offers a bot, next to the tools of
// the connectors. They reach the model through the same gateway and look the
// same to it; the difference is that the core runs them.

import type { CanonicalEvent } from '../core/events.ts';
import { foldThread } from '../core/fold.ts';
import type { BotSource, InternalTool } from '../registry/registry.ts';
import type { InternalToolHandler, ToolOutcome } from './gateway.ts';
import type { TurnGrant } from './tokens.ts';

type Deps = {
  bots: BotSource;
  harness: {
    runChildTurn(parent: TurnGrant, input: { botId: string; task: string }, signal?: AbortSignal): Promise<string>;
    history(threadId: string): Promise<CanonicalEvent[]>;
  };
};

const READ_THREAD_MAX_MESSAGES = 50;
const READ_THREAD_MAX_CHARS = 20_000;
const SEPARATOR = '\n\n';

const failure = (error: unknown): ToolOutcome => ({ text: error instanceof Error ? error.message : String(error), isError: true });

export function internalTools(deps: Deps): Record<InternalTool, InternalToolHandler> {
  const delegate: InternalToolHandler = {
    // Built per turn: the list of bots changes when the person edits them.
    async spec(grant) {
      const others = deps.bots.list().filter((bot) => bot.id !== grant.botId);
      const list = others.length > 0 ? others.map((bot) => `- ${bot.id}: ${bot.name}`).join('\n') : '(there is no other bot right now)';
      return {
        name: 'delegate',
        description:
          'Hand a task to another bot and get its answer back. The other bot does not see this ' +
          'conversation: put everything it needs in `task`. Bots you can ask:\n' +
          list,
        inputSchema: {
          type: 'object',
          properties: {
            bot: others.length > 0 ? { type: 'string', enum: others.map((bot) => bot.id) } : { type: 'string' },
            task: { type: 'string' },
          },
          required: ['bot', 'task'],
        },
      };
    },
    async run(grant, args, signal) {
      const input = args as { bot?: unknown; task?: unknown } | null;
      if (typeof input !== 'object' || input === null || typeof input.bot !== 'string' || typeof input.task !== 'string') {
        return { text: 'delegate needs { bot: string, task: string }', isError: true };
      }
      try {
        const answer = await deps.harness.runChildTurn(grant, { botId: input.bot, task: input.task }, signal);
        return { text: answer.trim() === '' ? '(the bot answered with no text)' : answer, isError: false };
      } catch (error) {
        return failure(error);
      }
    },
  };

  const readThread: InternalToolHandler = {
    async spec() {
      return {
        name: 'read_thread',
        description: 'Read the finished messages of the conversation you are in (the person and the bots), oldest first.',
        // No thread parameter on purpose: a bot reads only the thread its turn belongs to.
        inputSchema: { type: 'object', properties: {} },
      };
    },
    async run(grant) {
      try {
        const state = foldThread(grant.threadId, await deps.harness.history(grant.threadId));
        const lines = state.messages
          .filter((message) => message.status === 'done' && message.text !== '')
          .slice(-READ_THREAD_MAX_MESSAGES)
          .map((message) => {
            const who = message.role === 'user' ? 'User' : (deps.bots.get(message.botId ?? '')?.name ?? message.botId ?? 'bot');
            return `${who}: ${message.text}`;
          });
        // Too long: the oldest messages go first, the newest are what matters.
        while (lines.length > 1 && lines.join(SEPARATOR).length > READ_THREAD_MAX_CHARS) lines.shift();
        const text = lines.join(SEPARATOR).slice(-READ_THREAD_MAX_CHARS);
        return { text: text === '' ? '(no finished messages yet)' : text, isError: false };
      } catch (error) {
        return failure(error);
      }
    },
  };

  return { delegate, read_thread: readThread };
}

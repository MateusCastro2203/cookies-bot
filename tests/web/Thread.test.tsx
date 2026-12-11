// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import type { ThreadState } from '../../src/core/fold.ts';
import type { BotConfig } from '../../src/harness/harness.ts';
import { Thread } from '../../web/src/components/Thread.tsx';
import { en } from '../../web/src/i18n/en.ts';

const bot: BotConfig = { id: 'biscoito', name: 'Biscoito', instructions: '', model: 'claude/haiku', mcpServers: [], internalTools: [] };

function failedThread(error: string): ThreadState {
  return {
    threadId: 'dm-biscoito',
    activeTurnId: null,
    seenIds: new Set(),
    messages: [{ id: 't1', role: 'bot', botId: 'biscoito', text: '', status: 'failed', error, usage: null, tools: [], parentTurnId: null, task: null }],
  };
}

afterEach(cleanup);

describe('Thread', () => {
  test('a missing claude CLI is explained in the interface language', () => {
    render(<Thread bot={bot} bots={[bot]} thread={failedThread('claude CLI not found')} />);
    expect(screen.getByText(new RegExp(en.errors.engine_missing.replace('.', '\\.')))).toBeTruthy();
    expect(screen.queryByText(/claude CLI not found/)).toBeNull();
  });

  test('tool calls are listed under the message with their state in words', () => {
    const thread: ThreadState = {
      threadId: 'dm-biscoito',
      activeTurnId: 't1',
      seenIds: new Set(),
      messages: [
        {
          id: 't1',
          role: 'bot',
          botId: 'biscoito',
          text: '',
          status: 'streaming',
          error: null,
          usage: null,
          parentTurnId: null,
          task: null,
          tools: [
            { id: 'u1', name: 'notes · list_notes', status: 'ok' },
            { id: 'u2', name: 'notes · read_note', status: 'error' },
            { id: 'u3', name: 'notes · read_note', status: 'running' },
          ],
        },
      ],
    };
    render(<Thread bot={bot} bots={[bot]} thread={thread} />);
    const items = screen.getAllByRole('listitem').filter((li) => li.className === 'tool');
    expect(items.map((li) => li.textContent)).toEqual([
      `notes · list_notes${en.tool.ok}`,
      `notes · read_note${en.tool.error}`,
      `notes · read_note${en.tool.running}`,
    ]);
  });

  test('a message without tool calls shows no tool list', () => {
    render(<Thread bot={bot} bots={[bot]} thread={failedThread('x')} />);
    expect(document.querySelector('.tools')).toBeNull();
  });

  test('any other engine failure is shown as it came', () => {
    render(<Thread bot={bot} bots={[bot]} thread={failedThread('model overloaded')} />);
    expect(screen.getByText(/model overloaded/)).toBeTruthy();
  });

  describe('messages from more than one bot', () => {
    const maestro: BotConfig = { id: 'maestro', name: 'Maestro', instructions: '', model: 'claude/haiku', mcpServers: [], internalTools: ['delegate'] };
    const arquivista: BotConfig = { id: 'arquivista', name: 'Arquivista', instructions: '', model: 'claude/haiku', mcpServers: ['notes'], internalTools: [] };
    const base = { status: 'done' as const, error: null, usage: null, tools: [], parentTurnId: null, task: null };
    const thread: ThreadState = {
      threadId: 'dm-maestro',
      activeTurnId: null,
      seenIds: new Set(),
      messages: [
        { ...base, id: 'u1', role: 'user', botId: null, text: 'when is the pilot?' },
        { ...base, id: 'r1', role: 'bot', botId: 'maestro', text: 'The pilot is on the 20th.' },
        { ...base, id: 'c1', role: 'bot', botId: 'arquivista', text: 'Day 20, from segunda.md.', parentTurnId: 'r1', task: 'Find the pilot day in the notes.' },
        { ...base, id: 'c2', role: 'bot', botId: 'gone-bot', text: 'old answer', parentTurnId: 'r1', task: null },
      ],
    };

    test('each bot message is signed by the bot that wrote it, not by the bot of the conversation', () => {
      render(<Thread bot={maestro} bots={[maestro, arquivista]} thread={thread} />);
      const authors = [...document.querySelectorAll('.message .author')].map((el) => el.textContent);
      expect(authors).toEqual([en.you, 'Maestro', 'Arquivista', 'gone-bot']);
    });

    test('a delegated turn is marked as a child and shows who asked and what for', () => {
      render(<Thread bot={maestro} bots={[maestro, arquivista]} thread={thread} />);
      const items = [...document.querySelectorAll('li.message')];
      expect(items.map((el) => el.getAttribute('data-child'))).toEqual([null, null, 'true', 'true']);
      expect(items[2]!.querySelector('.task')!.textContent).toBe(`${en.delegatedBy('Maestro')} Find the pilot day in the notes.`);
      expect(items[3]!.querySelector('.task')).toBeNull();
      expect(items[1]!.querySelector('.task')).toBeNull();
    });

    test('a child whose parent is not in the thread still shows its task', () => {
      const orphan: ThreadState = { ...thread, messages: [{ ...thread.messages[2]!, parentTurnId: 'missing' }] };
      render(<Thread bot={maestro} bots={[maestro, arquivista]} thread={orphan} />);
      expect(document.querySelector('.task')!.textContent).toContain('Find the pilot day in the notes.');
    });
  });
});

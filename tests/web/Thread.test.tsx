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
    render(<Thread bot={bot} thread={failedThread('claude CLI not found')} />);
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
    render(<Thread bot={bot} thread={thread} />);
    const items = screen.getAllByRole('listitem').filter((li) => li.className === 'tool');
    expect(items.map((li) => li.textContent)).toEqual([
      `notes · list_notes${en.tool.ok}`,
      `notes · read_note${en.tool.error}`,
      `notes · read_note${en.tool.running}`,
    ]);
  });

  test('a message without tool calls shows no tool list', () => {
    render(<Thread bot={bot} thread={failedThread('x')} />);
    expect(document.querySelector('.tools')).toBeNull();
  });

  test('any other engine failure is shown as it came', () => {
    render(<Thread bot={bot} thread={failedThread('model overloaded')} />);
    expect(screen.getByText(/model overloaded/)).toBeTruthy();
  });
});

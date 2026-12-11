// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import type { ThreadState } from '../../src/core/fold.ts';
import type { BotConfig } from '../../src/harness/harness.ts';
import { Thread } from '../../web/src/components/Thread.tsx';
import { en } from '../../web/src/i18n/en.ts';

const bot: BotConfig = { id: 'biscoito', name: 'Biscoito', instructions: '', model: 'claude/haiku', mcpServers: [] };

function failedThread(error: string): ThreadState {
  return {
    threadId: 'dm-biscoito',
    activeTurnId: null,
    seenIds: new Set(),
    messages: [{ id: 't1', role: 'bot', botId: 'biscoito', text: '', status: 'failed', error, usage: null, tools: [] }],
  };
}

afterEach(cleanup);

describe('Thread', () => {
  test('a missing claude CLI is explained in the interface language', () => {
    render(<Thread bot={bot} thread={failedThread('claude CLI not found')} />);
    expect(screen.getByText(new RegExp(en.errors.engine_missing.replace('.', '\\.')))).toBeTruthy();
    expect(screen.queryByText(/claude CLI not found/)).toBeNull();
  });

  test('any other engine failure is shown as it came', () => {
    render(<Thread bot={bot} thread={failedThread('model overloaded')} />);
    expect(screen.getByText(/model overloaded/)).toBeTruthy();
  });
});

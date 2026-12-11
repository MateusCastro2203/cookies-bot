import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  buildClaudeArgs,
  ClaudeCliNotFoundError,
  ClaudeDriver,
  translateClaudeLine,
  type ClaudeTurnState,
} from '../../src/drivers/claude.ts';
import type { DriverOutput, TurnInput } from '../../src/drivers/driver.ts';

const fakeCli = join(import.meta.dirname, '../fixtures/fake-claude.mjs');
const fixturePath = (name: string) => join(import.meta.dirname, `../fixtures/claude/${name}.ndjson`);

async function fixtureLines(name: string): Promise<unknown[]> {
  const text = await readFile(fixturePath(name), 'utf8');
  return text.trimEnd().split('\n').map((line) => JSON.parse(line));
}

const newState = (): ClaudeTurnState => ({ text: '', sessionRef: null, finished: false });

function outputsOf(state: ClaudeTurnState, line: unknown): DriverOutput[] {
  const result = translateClaudeLine(state, line);
  if (result.kind !== 'outputs') throw new Error(`expected outputs, got error: ${result.message}`);
  return result.outputs;
}

const delta = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
});

describe('translateClaudeLine', () => {
  test('the recorded successful turn becomes session, deltas, done and usage, in order', async () => {
    const state = newState();
    const outputs = (await fixtureLines('ok')).flatMap((line) => outputsOf(state, line));

    expect(outputs).toEqual([
      { type: 'session.ref', data: { sessionRef: 'sess-fixture-0001' } },
      { type: 'text.delta', data: { text: 'hello from ' } },
      { type: 'text.delta', data: { text: 'the probe' } },
      { type: 'text.done', data: { text: 'hello from the probe' } },
      { type: 'turn.usage', data: { inputTokens: 1641, outputTokens: 8 } },
    ]);
    expect(state.finished).toBe(true);
  });

  test('the session is reported only once per turn', () => {
    const state = newState();
    const init = { type: 'system', subtype: 'init', session_id: 's1' };
    expect(outputsOf(state, init)).toHaveLength(1);
    expect(outputsOf(state, init)).toEqual([]);
  });

  test('an init without a usable session id reports nothing', () => {
    expect(outputsOf(newState(), { type: 'system', subtype: 'init' })).toEqual([]);
    expect(outputsOf(newState(), { type: 'system', subtype: 'init', session_id: '' })).toEqual([]);
    expect(outputsOf(newState(), { type: 'system', subtype: 'init', session_id: 'x'.repeat(201) })).toEqual([]);
  });

  test('an empty text delta is dropped', () => {
    expect(outputsOf(newState(), delta(''))).toEqual([]);
  });

  test('deltas that are not text are ignored', () => {
    const thinking = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } };
    expect(outputsOf(newState(), thinking)).toEqual([]);
  });

  test('a result with no streamed text falls back to its own result text', () => {
    const state = newState();
    const outputs = outputsOf(state, { type: 'result', is_error: false, result: 'whole answer', usage: { input_tokens: 3, output_tokens: 4 } });
    expect(outputs).toEqual([
      { type: 'text.done', data: { text: 'whole answer' } },
      { type: 'turn.usage', data: { inputTokens: 3, outputTokens: 4 } },
    ]);
  });

  test('missing or odd usage counts as zero', () => {
    const outputs = outputsOf(newState(), { type: 'result', is_error: false, result: 'x', usage: { input_tokens: 'many', output_tokens: -3 } });
    expect(outputs.at(-1)).toEqual({ type: 'turn.usage', data: { inputTokens: 0, outputTokens: 0 } });
    const noUsage = outputsOf(newState(), { type: 'result', is_error: false, result: 'x' });
    expect(noUsage.at(-1)).toEqual({ type: 'turn.usage', data: { inputTokens: 0, outputTokens: 0 } });
  });

  test('an error result carries the CLI message', async () => {
    const state = newState();
    const results = (await fixtureLines('bad-model')).map((line) => translateClaudeLine(state, line));
    expect(results.at(-1)).toEqual({
      kind: 'error',
      message: expect.stringContaining('no-such-model-xyz'),
    });
    expect(state.finished).toBe(false);
  });

  test('an error result without a message gets a generic one', () => {
    expect(translateClaudeLine(newState(), { type: 'result', is_error: true, result: null })).toEqual({
      kind: 'error',
      message: 'claude reported an error',
    });
  });

  test('a second result line is ignored', () => {
    const state = newState();
    outputsOf(state, { type: 'result', is_error: false, result: 'a' });
    expect(outputsOf(state, { type: 'result', is_error: false, result: 'b' })).toEqual([]);
  });

  test.each([[null], [42], ['text'], [[]], [{}], [{ type: 'assistant' }], [{ type: 'rate_limit_event' }], [{ type: 'stream_event' }], [{ type: 'stream_event', event: null }]])(
    '%j produces nothing and does not throw',
    (line) => {
      expect(outputsOf(newState(), line)).toEqual([]);
    },
  );
});

describe('translateClaudeLine with tools', () => {
  const textStart = { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } };

  test('tool calls are not reported by the driver: the gateway sees them itself', async () => {
    const state = newState();
    const outputs = (await fixtureLines('tools')).flatMap((line) => outputsOf(state, line));
    expect(new Set(outputs.map((o) => o.type))).toEqual(new Set(['session.ref', 'text.delta', 'text.done', 'turn.usage']));
    const done = outputs.find((o) => o.type === 'text.done');
    const streamed = outputs.filter((o) => o.type === 'text.delta').map((o) => (o.type === 'text.delta' ? o.data.text : '')).join('');
    expect(done?.type === 'text.done' && done.data.text).toBe(streamed);
    expect(streamed).toContain('\n\n');
  });

  test('odd assistant and user lines produce nothing', () => {
    const state = newState();
    expect(outputsOf(state, { type: 'assistant', message: { content: 'not a list' } })).toEqual([]);
    expect(outputsOf(state, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }] } })).toEqual([]);
    expect(outputsOf(state, { type: 'user', message: null })).toEqual([]);
  });

  test('a second text block is separated from the first by a blank line', () => {
    const state = newState();
    expect(outputsOf(state, textStart)).toEqual([]);
    outputsOf(state, delta('Let me check.'));
    expect(outputsOf(state, textStart)).toEqual([{ type: 'text.delta', data: { text: '\n\n' } }]);
    outputsOf(state, delta('Done.'));
    const outputs = outputsOf(state, { type: 'result', is_error: false, result: 'Done.' });
    expect(outputs[0]).toEqual({ type: 'text.done', data: { text: 'Let me check.\n\nDone.' } });
  });
});

describe('buildClaudeArgs and the gateway', () => {
  const base = { model: 'haiku', systemPrompt: '', sessionRef: null };
  const valueAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  test('no gateway: no --mcp-config and no --allowedTools, and still no servers of the user', () => {
    const args = buildClaudeArgs(base, 'id', null);
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--allowedTools');
    expect(args).toContain('--strict-mcp-config');
  });

  test('with a gateway: the config file path is passed and only the gateway tools are allowed', () => {
    const args = buildClaudeArgs(base, 'id', '/home/engine/mcp-1.json');
    expect(valueAfter(args, '--mcp-config')).toBe('/home/engine/mcp-1.json');
    expect(valueAfter(args, '--allowedTools')).toBe('mcp__cookies');
    expect(args).toContain('--strict-mcp-config');
    expect(valueAfter(args, '--tools')).toBe('');
  });
});

describe('buildClaudeArgs', () => {
  const base = { model: 'haiku', systemPrompt: 'be brief', sessionRef: null };

  test('a new conversation uses --session-id with the given id', () => {
    const args = buildClaudeArgs(base, 'new-id', null);
    expect(args).toEqual([
      '-p',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--model', 'haiku',
      '--tools', '',
      '--setting-sources', '',
      '--strict-mcp-config',
      '--settings', '{"permissions":{"deny":["Read"]}}',
      '--system-prompt', 'be brief',
      '--session-id', 'new-id',
    ]);
  });

  test('a known session uses --resume and never --session-id', () => {
    const args = buildClaudeArgs({ ...base, sessionRef: 'old-id' }, 'new-id', null);
    expect(args.slice(-2)).toEqual(['--resume', 'old-id']);
    expect(args).not.toContain('--session-id');
    expect(args).not.toContain('new-id');
  });

  test.each([['--mcp-config=x'], ['-p'], [''], ['a b'], ['x'.repeat(201)], ['../etc']])(
    'a stored session that does not look like an id (%j) is not resumed',
    (sessionRef) => {
      const args = buildClaudeArgs({ ...base, sessionRef }, 'new-id', null);
      // '-p' and '' are legitimately among the arguments, so check the flag, not the value.
      expect(args).not.toContain('--resume');
      expect(args.slice(-2)).toEqual(['--session-id', 'new-id']);
    },
  );

  test('an empty system prompt leaves --system-prompt out', () => {
    expect(buildClaudeArgs({ ...base, systemPrompt: '' }, 'new-id', null)).not.toContain('--system-prompt');
  });
});

describe('ClaudeDriver process', () => {
  let dir: string;
  let controller: AbortController;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cookies-claude-'));
    controller = new AbortController();
  });

  afterEach(async () => {
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  });

  function driverFor(mode: string, extraEnv: Record<string, string> = {}, command = process.execPath) {
    return new ClaudeDriver({
      command,
      commandArgs: command === process.execPath ? [fakeCli] : [],
      cwd: join(dir, 'engine-cwd'),
      env: { PATH: process.env.PATH ?? '', FAKE_CLAUDE_MODE: mode, ...extraEnv },
      killGraceMs: 300,
    });
  }

  function turn(overrides: Partial<TurnInput> = {}): TurnInput {
    return { prompt: 'hi', model: 'haiku', systemPrompt: 'be brief', mcpEndpoint: null, sessionRef: null, signal: controller.signal, ...overrides };
  }

  async function collect(driver: ClaudeDriver, input: TurnInput): Promise<DriverOutput[]> {
    const outputs: DriverOutput[] = [];
    for await (const output of driver.runTurn(input)) outputs.push(output);
    return outputs;
  }

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function waitFor(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  test('a successful run, with a line split across two chunks, yields the full sequence', async () => {
    const outputs = await collect(driverFor('ok'), turn());
    expect(outputs.map((o) => o.type)).toEqual(['session.ref', 'text.delta', 'text.delta', 'text.done', 'turn.usage']);
    expect(outputs[3]).toEqual({ type: 'text.done', data: { text: 'hello from the probe' } });
  });

  test('a new conversation reports the session id it asked the CLI to use', async () => {
    const argsFile = join(dir, 'args.json');
    const outputs = await collect(driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn());
    const { args } = JSON.parse(await readFile(argsFile, 'utf8')) as { args: string[] };
    const asked = args[args.indexOf('--session-id') + 1];
    expect(asked).toMatch(/^[0-9a-f-]{36}$/);
    expect(outputs[0]).toEqual({ type: 'session.ref', data: { sessionRef: asked } });
  });

  test('a known session is resumed', async () => {
    const argsFile = join(dir, 'args.json');
    await collect(driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn({ sessionRef: 'kept-session' }));
    const { args } = JSON.parse(await readFile(argsFile, 'utf8')) as { args: string[] };
    expect(args.slice(-2)).toEqual(['--resume', 'kept-session']);
  });

  test('the prompt travels by stdin, even when it looks like a flag, and never as an argument', async () => {
    const argsFile = join(dir, 'args.json');
    const outputs = await collect(driverFor('echo-stdin', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn({ prompt: '--help' }));
    expect(outputs.find((o) => o.type === 'text.done')).toEqual({ type: 'text.done', data: { text: '--help' } });
    const { args } = JSON.parse(await readFile(argsFile, 'utf8')) as { args: string[] };
    expect(args).not.toContain('--help');
  });

  test('a 200 000 character prompt arrives whole', async () => {
    const prompt = 'ã'.repeat(200_000);
    const outputs = await collect(driverFor('echo-stdin'), turn({ prompt }));
    const done = outputs.find((o) => o.type === 'text.done');
    expect(done?.type === 'text.done' && done.data.text === prompt).toBe(true);
  });

  test('a stdout line that is not JSON is skipped', async () => {
    const outputs = await collect(driverFor('echo-stdin'), turn());
    expect(outputs.map((o) => o.type)).toEqual(['session.ref', 'text.delta', 'text.done', 'turn.usage']);
  });

  test('runs in its own working directory, creating it', async () => {
    const argsFile = join(dir, 'args.json');
    await collect(driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn());
    const { cwd } = JSON.parse(await readFile(argsFile, 'utf8')) as { cwd: string };
    expect(cwd.endsWith('engine-cwd')).toBe(true);
  });

  test('never hands an API key or auth token to the CLI', async () => {
    const argsFile = join(dir, 'args.json');
    const driver = driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile, ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't' });
    await collect(driver, turn());
    expect(JSON.parse(await readFile(argsFile, 'utf8'))).toMatchObject({ hasApiKey: false, hasAuthToken: false });
  });

  test('only the subscription can pay: provider switches and the core token never reach the CLI', async () => {
    const argsFile = join(dir, 'args.json');
    const driver = driverFor('ok', {
      FAKE_CLAUDE_ARGSFILE: argsFile,
      ANTHROPIC_BASE_URL: 'http://elsewhere',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      COOKIES_TOKEN: 'core-secret',
      COOKIES_HOME: '/somewhere',
    });
    await collect(driver, turn());
    const { envNames } = JSON.parse(await readFile(argsFile, 'utf8')) as { envNames: string[] };
    expect(envNames.filter((name) => /^(ANTHROPIC_|CLAUDE_CODE_USE_|COOKIES_)/.test(name))).toEqual([]);
    expect(envNames).toContain('PATH');
  });

  test('the turn ends at the result line even if the CLI does not exit', async () => {
    const started = Date.now();
    const outputs = await collect(driverFor('linger'), turn());
    expect(outputs.at(-1)).toMatchObject({ type: 'turn.usage' });
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  test('an error result fails the turn even if the CLI does not exit', async () => {
    const started = Date.now();
    await expect(collect(driverFor('linger-error'), turn())).rejects.toThrow(/no-such-model-xyz/);
    expect(Date.now() - started).toBeLessThan(3_500);
  });

  describe('gateway config file', () => {
    const endpoint = { url: 'http://127.0.0.1:4321/mcp', token: 'turn-token-abc' };
    type Seen = { args: string[]; mcpConfig: { path: string; mode: number; content: unknown } | null };
    const configFiles = async () => (await readdir(join(dir, 'engine-cwd'))).filter((name) => name.startsWith('mcp-'));

    test('the CLI gets a private file that points to the gateway, and the token is in no argument', async () => {
      const argsFile = join(dir, 'args.json');
      const outputs = await collect(driverFor('tools', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn({ mcpEndpoint: endpoint }));

      expect(outputs.at(-1)!.type).toBe('turn.usage');
      expect(outputs.some((o) => (o.type as string).startsWith('tool.'))).toBe(false);
      const seen = JSON.parse(await readFile(argsFile, 'utf8')) as Seen;
      expect(seen.args.join(' ')).not.toContain('turn-token-abc');
      expect(seen.args[seen.args.indexOf('--allowedTools') + 1]).toBe('mcp__cookies');
      expect(seen.mcpConfig!.path.startsWith(join(dir, 'engine-cwd'))).toBe(true);
      expect(seen.mcpConfig!.mode & 0o777).toBe(0o600);
      expect(seen.mcpConfig!.content).toEqual({
        mcpServers: { cookies: { type: 'http', url: 'http://127.0.0.1:4321/mcp', headers: { Authorization: 'Bearer turn-token-abc' } } },
      });
    });

    test('the CLI is told never to send loopback requests through a proxy, keeping what was already excluded', async () => {
      const argsFile = join(dir, 'args.json');
      await collect(driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile, NO_PROXY: 'internal.example', HTTP_PROXY: 'http://proxy:8080' }), turn({ mcpEndpoint: endpoint }));
      const { noProxy } = JSON.parse(await readFile(argsFile, 'utf8')) as { noProxy: string[] };
      expect(noProxy).toEqual(['internal.example,127.0.0.1,localhost', 'internal.example,127.0.0.1,localhost']);
    });

    test('without a gateway no file is written and no flag is passed', async () => {
      const argsFile = join(dir, 'args.json');
      await collect(driverFor('ok', { FAKE_CLAUDE_ARGSFILE: argsFile }), turn());
      const seen = JSON.parse(await readFile(argsFile, 'utf8')) as Seen;
      expect(seen.args).not.toContain('--mcp-config');
      expect(seen.mcpConfig).toBeNull();
      expect(await configFiles()).toEqual([]);
    });

    test.each(['ok', 'crash', 'bad-model'])('the file is gone after a turn that ends as "%s"', async (mode) => {
      await collect(driverFor(mode), turn({ mcpEndpoint: endpoint })).catch(() => {});
      expect(await configFiles()).toEqual([]);
    });

    test('the file is gone after a cancelled turn', async () => {
      const pending = collect(driverFor('slow'), turn({ mcpEndpoint: endpoint })).catch((error: Error) => error.name);
      expect(await waitFor(async () => (await configFiles().catch(() => [])).length === 1)).toBe(true);
      controller.abort();
      expect(await pending).toBe('AbortError');
      expect(await configFiles()).toEqual([]);
    });

    test('a retry after a lost session gets a file of its own and leaves none behind', async () => {
      const outputs = await collect(driverFor('unknown-session'), turn({ mcpEndpoint: endpoint, sessionRef: 'old-session' }));
      expect(outputs.at(-1)!.type).toBe('turn.usage');
      expect(await configFiles()).toEqual([]);
    });
  });

  test('an error reported by the CLI fails the turn with its message', async () => {
    await expect(collect(driverFor('bad-model'), turn())).rejects.toThrow(/no-such-model-xyz/);
  });

  test('a crash without a result fails with the exit code and stderr', async () => {
    await expect(collect(driverFor('crash'), turn())).rejects.toThrow(/code 3[\s\S]*boom/);
  });

  test('a missing CLI fails with ClaudeCliNotFoundError', async () => {
    const driver = driverFor('ok', {}, join(dir, 'no-such-binary'));
    const error = await collect(driver, turn()).catch((e) => e);
    expect(error).toBeInstanceOf(ClaudeCliNotFoundError);
    expect(error.message).toBe('claude CLI not found');
  });

  test('a session the CLI no longer has is replaced by a new one, once', async () => {
    const outputs = await collect(driverFor('unknown-session'), turn({ sessionRef: 'gone-session' }));
    expect(outputs.map((o) => o.type)).toEqual(['session.ref', 'text.delta', 'text.delta', 'text.done', 'turn.usage']);
    const ref = outputs[0];
    expect(ref?.type === 'session.ref' && ref.data.sessionRef !== 'gone-session').toBe(true);
  });

  const runsIn = async (countFile: string) => (await readFile(countFile, 'utf8')).trim().split('\n').length;

  test('when the new session fails too, the turn fails: there is no third try', async () => {
    const countFile = join(dir, 'count');
    const driver = driverFor('unknown-session-always', { FAKE_CLAUDE_COUNTFILE: countFile });
    await expect(collect(driver, turn({ sessionRef: 'gone-session' }))).rejects.toThrow();
    expect(await runsIn(countFile)).toBe(2);
  });

  test('a lost session is not retried when the turn had no session to begin with', async () => {
    const countFile = join(dir, 'count');
    const driver = driverFor('unknown-session-always', { FAKE_CLAUDE_COUNTFILE: countFile });
    await expect(collect(driver, turn({ sessionRef: null }))).rejects.toThrow();
    expect(await runsIn(countFile)).toBe(1);
  });

  test('a lost session is not retried once text was already shown', async () => {
    const countFile = join(dir, 'count');
    const driver = driverFor('text-then-unknown-session', { FAKE_CLAUDE_COUNTFILE: countFile });
    const outputs: DriverOutput[] = [];
    const run = (async () => {
      for await (const output of driver.runTurn(turn({ sessionRef: 'gone-session' }))) outputs.push(output);
    })();
    await expect(run).rejects.toThrow();
    expect(outputs).toEqual([{ type: 'text.delta', data: { text: 'partial' } }]);
    expect(await runsIn(countFile)).toBe(1);
  });

  async function abortAfterFirstText(driver: ClaudeDriver) {
    const run = (async () => {
      for await (const output of driver.runTurn(turn())) {
        if (output.type === 'text.delta') controller.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
  }

  test('a CLI that ignores the request to stop is killed after the grace period', async () => {
    const pidFile = join(dir, 'pid');
    await abortAfterFirstText(driverFor('stubborn', { FAKE_CLAUDE_PIDFILE: pidFile }));
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(await waitFor(() => !isAlive(pid))).toBe(true);
  });

  test('stopping reaches the real process behind a wrapper script', async () => {
    const pidFile = join(dir, 'pid');
    const wrapper = join(dir, 'wrapper.sh');
    await writeFile(wrapper, `#!/bin/sh\n"${process.execPath}" "${fakeCli}" "$@"\n`);
    await chmod(wrapper, 0o755);
    await abortAfterFirstText(driverFor('slow', { FAKE_CLAUDE_PIDFILE: pidFile }, wrapper));
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(await waitFor(() => !isAlive(pid))).toBe(true);
  });

  test('stop() ends every running CLI, even a stubborn one, and only then resolves', async () => {
    const pidFile = join(dir, 'pid');
    const driver = driverFor('stubborn', { FAKE_CLAUDE_PIDFILE: pidFile });
    let sawText = false;
    const run = (async () => {
      for await (const output of driver.runTurn(turn())) if (output.type === 'text.delta') sawText = true;
    })().catch(() => {});
    expect(await waitFor(() => sawText)).toBe(true);
    const pid = Number(await readFile(pidFile, 'utf8'));

    await driver.stop();

    expect(isAlive(pid)).toBe(false);
    await run;
  });

  test('stop() with nothing running resolves at once', async () => {
    await driverFor('ok').stop();
  });

  test('aborting mid-turn throws AbortError and kills the child', async () => {
    const pidFile = join(dir, 'pid');
    const driver = driverFor('slow', { FAKE_CLAUDE_PIDFILE: pidFile });
    const outputs: DriverOutput[] = [];
    const run = (async () => {
      for await (const output of driver.runTurn(turn())) {
        outputs.push(output);
        if (output.type === 'text.delta') controller.abort();
      }
    })();

    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(outputs.map((o) => o.type)).toEqual(['session.ref', 'text.delta']);
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(await waitFor(() => !isAlive(pid))).toBe(true);
  });

  test('a signal that is already aborted never starts the CLI', async () => {
    const pidFile = join(dir, 'pid');
    controller.abort();
    await expect(collect(driverFor('slow', { FAKE_CLAUDE_PIDFILE: pidFile }), turn())).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(stat(pidFile)).rejects.toThrow();
  });

  test('a consumer that stops reading early also kills the child', async () => {
    const pidFile = join(dir, 'pid');
    for await (const output of driverFor('slow', { FAKE_CLAUDE_PIDFILE: pidFile }).runTurn(turn())) {
      if (output.type === 'text.delta') break;
    }
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(await waitFor(() => !isAlive(pid))).toBe(true);
  });

  test('probe reports an installed and logged-in CLI', async () => {
    expect(await driverFor('ok').probe()).toEqual({ installed: true, loggedIn: true, models: ['haiku', 'sonnet', 'opus'] });
  });

  test('probe reports a logged-out CLI', async () => {
    expect(await driverFor('ok', { FAKE_CLAUDE_LOGGED_OUT: '1' }).probe()).toMatchObject({ installed: true, loggedIn: false });
  });

  test('probe reports a missing CLI without throwing', async () => {
    const driver = driverFor('ok', {}, join(dir, 'no-such-binary'));
    expect(await driver.probe()).toEqual({ installed: false, loggedIn: false, models: [] });
  });
});

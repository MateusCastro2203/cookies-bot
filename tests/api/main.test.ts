import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const entry = join(import.meta.dirname, '../../src/api/main.ts');
const fakeClaude = join(import.meta.dirname, '../fixtures/fake-claude.mjs');

let home: string;
let child: ChildProcess | null = null;

function start(env: Record<string, string>, stdin: 'ignore' | 'pipe' = 'ignore') {
  const proc = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH ?? '', COOKIES_HOME: home, ...env },
    stdio: [stdin, 'pipe', 'pipe'],
  });
  child = proc;
  let stdout = '';
  let stderr = '';
  proc.stdout!.on('data', (chunk) => (stdout += chunk));
  proc.stderr!.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  const port = new Promise<number>((resolve, reject) => {
    proc.stdout!.on('data', () => {
      const match = /^COOKIES_LISTENING (\{.*\})$/m.exec(stdout);
      if (match) resolve(JSON.parse(match[1]!).port);
    });
    void exited.then((code) => reject(new Error(`core exited with ${code} before listening: ${stderr}`)));
  });
  port.catch(() => {});
  return { proc, port, exited, output: () => ({ stdout, stderr }) };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cookies-main-'));
});

afterEach(async () => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  child = null;
  await rm(home, { recursive: true, force: true });
});

describe('core process', () => {
  test('without COOKIES_TOKEN it exits with code 1 and says why', async () => {
    const core = start({});
    expect(await core.exited).toBe(1);
    expect(core.output().stderr).toContain('COOKIES_TOKEN');
  });

  test('listens on 127.0.0.1, runs a turn, persists it and exits 0 on SIGTERM', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    const port = await core.port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };

    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/bots`)).status).toBe(401);

    const bots = (await (await fetch(`${base}/bots`, { headers })).json()) as { bots: { id: string }[] };
    expect(bots.bots.map((b) => b.id)).toEqual(['biscoito', 'arquivista', 'migalha', 'farelo', 'maestro']);

    const sent = await fetch(`${base}/threads/dm-farelo/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ botId: 'farelo', text: 'oi' }),
    });
    expect(sent.status).toBe(202);

    let types: string[] = [];
    for (let attempt = 0; attempt < 100 && !types.includes('turn.completed'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const history = (await (await fetch(`${base}/threads/dm-farelo/events`, { headers })).json()) as {
        events: { type: string }[];
      };
      types = history.events.map((e) => e.type);
    }
    expect(types.at(-1)).toBe('turn.completed');

    const onDisk = await readFile(join(home, 'threads', 'dm-farelo.ndjson'), 'utf8');
    expect(onDisk.trimEnd().split('\n')).toHaveLength(types.length);

    core.proc.kill('SIGTERM');
    expect(await core.exited).toBe(0);
  }, 20_000);

  test('SIGTERM during a turn and with an SSE client connected still exits 0', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    const base = `http://127.0.0.1:${await core.port}`;
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };

    const stream = await fetch(`${base}/events`, { headers });
    const reader = stream.body!.getReader();
    await reader.read();

    await fetch(`${base}/threads/dm-farelo/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ botId: 'farelo', text: 'conta uma história' }),
    });

    core.proc.kill('SIGTERM');
    expect(await core.exited).toBe(0);
    await reader.cancel().catch(() => {});

    const onDisk = await readFile(join(home, 'threads', 'dm-farelo.ndjson'), 'utf8');
    const last = JSON.parse(onDisk.trimEnd().split('\n').at(-1)!);
    expect(last).toMatchObject({ type: 'turn.failed', data: { code: 'cancelled' } });
  }, 20_000);

  test('with COOKIES_EXIT_WITH_PARENT it exits when its stdin closes, as when the shell dies', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0', COOKIES_EXIT_WITH_PARENT: '1' }, 'pipe');
    await core.port;

    core.proc.stdin!.end();

    expect(await core.exited).toBe(0);
  }, 20_000);

  test('without COOKIES_EXIT_WITH_PARENT a closed stdin does not stop it', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' }, 'pipe');
    const port = await core.port;

    core.proc.stdin!.end();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  }, 20_000);

  async function runBiscoitoTurn(env: Record<string, string>) {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0', ...env });
    const base = `http://127.0.0.1:${await core.port}`;
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };
    const sent = await fetch(`${base}/threads/dm-biscoito/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ botId: 'biscoito', text: 'oi' }),
    });
    expect(sent.status).toBe(202);

    let events: { type: string; data: Record<string, unknown> }[] = [];
    const ended = () => events.some((e) => e.type === 'turn.completed' || e.type === 'turn.failed');
    for (let attempt = 0; attempt < 200 && !ended(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      events = ((await (await fetch(`${base}/threads/dm-biscoito/events`, { headers })).json()) as { events: typeof events }).events;
    }
    return { base, events };
  }

  test('Biscoito answers through the claude CLI and its session is recorded', async () => {
    const { events } = await runBiscoitoTurn({ COOKIES_CLAUDE_BIN: fakeClaude, FAKE_CLAUDE_MODE: 'ok' });

    expect(events.at(-1)!.type).toBe('turn.completed');
    expect(events.find((e) => e.type === 'turn.started')!.data).toEqual({ engine: 'claude', model: 'haiku' });
    expect(events.find((e) => e.type === 'text.done')!.data).toEqual({ text: 'hello from the probe' });
    expect(events.find((e) => e.type === 'session.ref')!.data).toMatchObject({ engine: 'claude' });
  }, 20_000);

  test('without the claude CLI the turn fails clearly and the core keeps running', async () => {
    const { base, events } = await runBiscoitoTurn({ COOKIES_CLAUDE_BIN: '/no/such/claude' });

    expect(events.at(-1)).toMatchObject({
      type: 'turn.failed',
      data: { code: 'driver_error', message: 'claude CLI not found' },
    });
    expect((await fetch(`${base}/health`)).status).toBe(200);
  }, 20_000);

  test('quitting mid-turn leaves no claude process behind, even one that ignores SIGTERM', async () => {
    const pidFile = join(home, 'claude.pid');
    const core = start({
      COOKIES_TOKEN: 'secret',
      COOKIES_PORT: '0',
      COOKIES_CLAUDE_BIN: fakeClaude,
      FAKE_CLAUDE_MODE: 'stubborn',
      FAKE_CLAUDE_PIDFILE: pidFile,
    });
    const base = `http://127.0.0.1:${await core.port}`;
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };
    await fetch(`${base}/threads/dm-biscoito/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ botId: 'biscoito', text: 'oi' }),
    });
    let pid = 0;
    for (let attempt = 0; attempt < 100 && pid === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
    }
    expect(pid).toBeGreaterThan(0);

    core.proc.kill('SIGTERM');
    expect(await core.exited).toBe(0);

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
  }, 20_000);

  test('the first run writes bots.json with the five default bots', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    await core.port;
    const saved = JSON.parse(await readFile(join(home, 'bots.json'), 'utf8')) as {
      version: number;
      bots: { id: string; mcpServers: string[]; internalTools: string[] }[];
    };
    expect(saved.version).toBe(1);
    expect(saved.bots.map((b) => [b.id, b.mcpServers, b.internalTools])).toEqual([
      ['biscoito', [], []],
      ['arquivista', ['notes'], []],
      ['migalha', [], []],
      ['farelo', [], []],
      ['maestro', [], ['delegate', 'read_thread']],
    ]);
  }, 20_000);

  test('a bot created over HTTP is still there after the core restarts', async () => {
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };
    const first = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    const created = await fetch(`http://127.0.0.1:${await first.port}/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Padeiro', instructions: 'Talk about bread.', model: 'fake/fast', mcpServers: ['notes'], internalTools: [] }),
    });
    expect(created.status).toBe(201);
    first.proc.kill('SIGTERM');
    expect(await first.exited).toBe(0);

    const second = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    const listed = (await (await fetch(`http://127.0.0.1:${await second.port}/bots`, { headers })).json()) as {
      bots: { id: string; instructions: string }[];
    };
    expect(listed.bots.at(-1)).toMatchObject({ id: 'padeiro', instructions: 'Talk about bread.' });
    expect(listed.bots).toHaveLength(6);
  }, 20_000);

  test('the engines and the MCP catalog are served, without any command or path', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0', COOKIES_CLAUDE_BIN: fakeClaude });
    const base = `http://127.0.0.1:${await core.port}`;
    const headers = { Authorization: 'Bearer secret' };
    const engines = (await (await fetch(`${base}/engines`, { headers })).json()) as { engines: { id: string; installed: boolean }[] };
    expect(engines.engines.map((e) => [e.id, e.installed])).toEqual(expect.arrayContaining([['claude', true], ['fake', true]]));
    const servers = await (await fetch(`${base}/mcp-servers`, { headers })).text();
    expect(JSON.parse(servers).servers.map((s: { name: string }) => s.name)).toEqual(['notes']);
    expect(servers).not.toContain('notes.mjs');
    expect(servers).not.toContain('NOTES_DIR');
  }, 20_000);

  describe('gateway', () => {
    type Event = { type: string; turnId: string | null; botId: string | null; data: Record<string, unknown> };
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };

    async function ask(base: string, botId: string, text: string): Promise<Event[]> {
      const sent = await fetch(`${base}/threads/dm-${botId}/messages`, { method: 'POST', headers, body: JSON.stringify({ botId, text }) });
      expect(sent.status).toBe(202);
      const { turnId } = (await sent.json()) as { turnId: string };
      let events: Event[] = [];
      const ended = () => events.some((e) => e.turnId === turnId && (e.type === 'turn.completed' || e.type === 'turn.failed'));
      for (let attempt = 0; attempt < 200 && !ended(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        events = ((await (await fetch(`${base}/threads/dm-${botId}/events`, { headers })).json()) as { events: Event[] }).events;
      }
      expect(events.find((e) => e.turnId === turnId && e.type.startsWith('turn.') && e.type !== 'turn.started' && e.type !== 'turn.usage')?.type).toBe('turn.completed');
      return events;
    }
    const textOf = (events: Event[], botId: string) => String(events.filter((e) => e.type === 'text.done' && e.botId === botId).at(-1)?.data.text);
    const childrenOf = (pid: number) => {
      try {
        return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
      } catch {
        return [];
      }
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    test('a bot given a connector by an edit has its tools on the next message; the fake engine calls them through the gateway', async () => {
      const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
      const base = `http://127.0.0.1:${await core.port}`;

      const before = await ask(base, 'farelo', 'notas');
      expect(textOf(before, 'farelo')).toContain('[notes__list_notes] error: unknown tool');
      expect(before.filter((e) => e.type.startsWith('tool.'))).toEqual([]);

      const edited = await fetch(`${base}/bots/farelo`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ name: 'Farelo', instructions: 'You are Farelo. Answer quickly.', model: 'fake/fast', mcpServers: ['notes'] }),
      });
      expect(edited.status).toBe(200);

      const after = (await ask(base, 'farelo', 'notas')).slice(before.length);
      expect(textOf(after, 'farelo')).toContain('segunda.md');
      const requested = after.find((e) => e.type === 'tool.requested')!;
      const result = after.find((e) => e.type === 'tool.result')!;
      expect(requested).toMatchObject({ botId: 'farelo', data: { name: 'notes · list_notes', input: '{}' } });
      expect(result).toMatchObject({ botId: 'farelo', turnId: requested.turnId, data: { toolId: requested.data.toolId, ok: true } });

      // The notes server is now a child of the core; it must not outlive it.
      const servers = childrenOf(core.proc.pid!);
      expect(servers.length).toBeGreaterThan(0);
      core.proc.kill('SIGTERM');
      expect(await core.exited).toBe(0);
      expect(servers.map(alive)).toEqual(servers.map(() => false));
    }, 30_000);

    test('the claude CLI is pointed at the gateway with a token that works only during its turn', async () => {
      const argsFile = join(home, 'args.json');
      const core = start({
        COOKIES_TOKEN: 'secret',
        COOKIES_PORT: '0',
        COOKIES_CLAUDE_BIN: fakeClaude,
        FAKE_CLAUDE_MODE: 'gateway',
        FAKE_CLAUDE_ARGSFILE: argsFile,
        FAKE_CLAUDE_CALLS: JSON.stringify([
          { name: 'notes__read_note', arguments: { name: 'segunda.md' } },
          { name: 'delegate', arguments: { bot: 'farelo', task: 'oi' } },
        ]),
      });
      const port = await core.port;
      const base = `http://127.0.0.1:${port}`;

      const events = await ask(base, 'arquivista', 'o que foi decidido na segunda?');
      const answer = textOf(events, 'arquivista');
      // Its connector is loaded; a tool it was not given is neither listed nor runnable.
      expect(answer).toContain('tools: notes__list_notes,notes__read_note\n');
      expect(answer).toContain('notes__read_note: ');
      expect(answer).toContain('delegate (error): unknown tool');
      expect(events.filter((e) => e.type === 'tool.requested').map((e) => e.data.name)).toEqual(['notes · read_note']);
      expect(events.filter((e) => e.type === 'tool.result').map((e) => e.data.ok)).toEqual([true]);
      expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);

      const seen = JSON.parse(await readFile(argsFile, 'utf8')) as {
        args: string[];
        mcpConfig: { path: string; mode: number; content: { mcpServers: { cookies: { url: string; headers: { Authorization: string } } } } };
      };
      const { url, headers: turnHeaders } = seen.mcpConfig.content.mcpServers.cookies;
      expect(url).toBe(`http://127.0.0.1:${port}/mcp`);
      expect(seen.mcpConfig.mode & 0o777).toBe(0o600);
      expect(seen.args.join(' ')).not.toContain(turnHeaders.Authorization.slice('Bearer '.length));
      expect(seen.args.join(' ')).not.toContain('secret');
      await expect(stat(seen.mcpConfig.path)).rejects.toThrow();

      const late = await fetch(url, { method: 'POST', headers: turnHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(late.status).toBe(401);
      const asWindow = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(asWindow.status).toBe(401);
    }, 30_000);

    test('Maestro delegates to another bot: the child turn is recorded in the thread and its answer comes back', async () => {
      const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0', COOKIES_CLAUDE_BIN: fakeClaude, FAKE_CLAUDE_MODE: 'gateway' });
      const base = `http://127.0.0.1:${await core.port}`;

      const events = await ask(base, 'maestro', `call ${JSON.stringify([{ name: 'delegate', arguments: { bot: 'farelo', task: 'oi' } }])}`);
      const [rootStarted, childStarted] = events.filter((e) => e.type === 'turn.started');
      expect(childStarted).toMatchObject({ botId: 'farelo', data: { engine: 'fake', parentTurnId: rootStarted!.turnId, task: 'oi' } });
      expect(events.filter((e) => e.type === 'user.message')).toHaveLength(1);
      expect(textOf(events, 'farelo')).toContain('Oi!');
      expect(textOf(events, 'maestro')).toContain('tools: delegate,read_thread\n');
      expect(textOf(events, 'maestro')).toContain(`delegate: ${textOf(events, 'farelo')}`);
      expect(events.find((e) => e.type === 'tool.requested')).toMatchObject({ botId: 'maestro', turnId: rootStarted!.turnId, data: { name: 'delegate' } });
      expect(events.find((e) => e.type === 'tool.result')).toMatchObject({ data: { ok: true } });
    }, 30_000);

    test('the internal tools are listed for the editor', async () => {
      const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
      const res = await fetch(`http://127.0.0.1:${await core.port}/internal-tools`, { headers });
      expect(await res.json()).toEqual({ tools: ['delegate', 'read_thread'] });
    }, 20_000);
  });

  test('a port that is not a number is rejected with code 1', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: 'abc' });
    expect(await core.exited).toBe(1);
    expect(core.output().stderr).toContain('COOKIES_PORT');
  });
});

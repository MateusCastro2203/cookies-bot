import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    expect(bots.bots.map((b) => b.id)).toEqual(['biscoito', 'arquivista', 'migalha', 'farelo']);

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

  test('the first run writes bots.json with the four default bots', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: '0' });
    await core.port;
    const saved = JSON.parse(await readFile(join(home, 'bots.json'), 'utf8')) as {
      version: number;
      bots: { id: string; mcpServers: string[] }[];
    };
    expect(saved.version).toBe(1);
    expect(saved.bots.map((b) => [b.id, b.mcpServers])).toEqual([
      ['biscoito', []],
      ['arquivista', ['notes']],
      ['migalha', []],
      ['farelo', []],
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
    expect(listed.bots).toHaveLength(5);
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

  // Rewritten in the gateway wiring task: the engine now gets the gateway, not the server.
  test.skip('Arquivista hands the notes server to the CLI and its tool calls are recorded', async () => {
    const argsFile = join(home, 'args.json');
    const core = start({
      COOKIES_TOKEN: 'secret',
      COOKIES_PORT: '0',
      COOKIES_CLAUDE_BIN: fakeClaude,
      FAKE_CLAUDE_MODE: 'tools',
      FAKE_CLAUDE_ARGSFILE: argsFile,
    });
    const base = `http://127.0.0.1:${await core.port}`;
    const headers = { Authorization: 'Bearer secret', 'content-type': 'application/json' };
    await fetch(`${base}/threads/dm-arquivista/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ botId: 'arquivista', text: 'o que foi decidido na segunda?' }),
    });

    let events: { type: string; data: Record<string, unknown> }[] = [];
    for (let attempt = 0; attempt < 200 && events.at(-1)?.type !== 'turn.completed'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      events = ((await (await fetch(`${base}/threads/dm-arquivista/events`, { headers })).json()) as { events: typeof events }).events;
    }
    expect(events.at(-1)!.type).toBe('turn.completed');
    expect(events.filter((e) => e.type === 'tool.requested')).toHaveLength(4);
    expect(events.filter((e) => e.type === 'tool.result').map((e) => e.data.ok)).toEqual([true, true, true, false]);

    const { args } = JSON.parse(await readFile(argsFile, 'utf8')) as { args: string[] };
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]!) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const repo = join(import.meta.dirname, '../..');
    expect(config.mcpServers.notes).toEqual({
      command: process.execPath,
      args: [join(repo, 'mcp-servers/notes.mjs')],
      env: { NOTES_DIR: join(repo, 'config/notes-sample') },
    });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__notes');
  }, 20_000);

  test('a port that is not a number is rejected with code 1', async () => {
    const core = start({ COOKIES_TOKEN: 'secret', COOKIES_PORT: 'abc' });
    expect(await core.exited).toBe(1);
    expect(core.output().stderr).toContain('COOKIES_PORT');
  });
});

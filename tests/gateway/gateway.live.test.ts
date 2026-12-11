// The real `claude` CLI talking to the real gateway, so it spends subscription quota.
// Runs only when asked: COOKIES_LIVE=1 pnpm test tests/gateway/gateway.live.test.ts
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ClaudeDriver } from '../../src/drivers/claude.ts';
import { mountGateway } from '../../src/gateway/http.ts';
import { TurnTokens } from '../../src/gateway/tokens.ts';

type Event = { type: string; turnId: string | null; botId: string | null; data: Record<string, unknown> };

describe.skipIf(process.env.COOKIES_LIVE !== '1')('the gateway with the real claude CLI', () => {
  const entry = join(import.meta.dirname, '../../src/api/main.ts');
  const headers = { Authorization: 'Bearer live-secret', 'content-type': 'application/json' };
  let home: string;
  let core: ChildProcess;
  let base: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'cookies-gateway-live-'));
    core = spawn(process.execPath, [entry], {
      env: { ...process.env, COOKIES_HOME: home, COOKIES_TOKEN: 'live-secret', COOKIES_PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      let out = '';
      core.stdout!.on('data', (chunk) => {
        out += chunk;
        const match = /^COOKIES_LISTENING (\{.*\})$/m.exec(out);
        if (match) resolve(JSON.parse(match[1]!).port);
      });
      core.on('exit', (code) => reject(new Error(`core exited with ${code}`)));
    });
    base = `http://127.0.0.1:${port}`;
  }, 30_000);

  afterAll(async () => {
    core?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await rm(home, { recursive: true, force: true });
  });

  const events = async (botId: string) =>
    ((await (await fetch(`${base}/threads/dm-${botId}/events`, { headers })).json()) as { events: Event[] }).events;

  async function send(botId: string, text: string): Promise<string> {
    const res = await fetch(`${base}/threads/dm-${botId}/messages`, { method: 'POST', headers, body: JSON.stringify({ botId, text }) });
    expect(res.status).toBe(202);
    return ((await res.json()) as { turnId: string }).turnId;
  }

  async function ask(botId: string, text: string, timeoutMs = 150_000): Promise<Event[]> {
    const before = (await events(botId)).length;
    const turnId = await send(botId, text);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const all = await events(botId);
      if (all.some((e) => e.turnId === turnId && (e.type === 'turn.completed' || e.type === 'turn.failed'))) return all.slice(before);
      if (Date.now() > deadline) throw new Error(`turn did not end: ${JSON.stringify(all.slice(before).map((e) => e.type))}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  const textOf = (list: Event[], botId: string) => String(list.filter((e) => e.type === 'text.done' && e.botId === botId).at(-1)?.data.text ?? '');
  const cliProcesses = () => {
    try {
      // Every CLI the core starts has its config file, inside `home`, in its arguments.
      return execFileSync('pgrep', ['-f', home], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };

  test('Arquivista answers from a note, and the calls are recorded by the gateway', async () => {
    const list = await ask('arquivista', 'What was decided on Monday (segunda)? Quote the day of the pilot.');
    expect(list.at(-1)!.type).toBe('turn.completed');
    const requested = list.filter((e) => e.type === 'tool.requested');
    const results = list.filter((e) => e.type === 'tool.result');
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((e) => String(e.data.name).startsWith('notes · '))).toBe(true);
    expect(results.length).toBe(requested.length);
    expect(results.some((e) => e.data.ok === true)).toBe(true);
    expect(textOf(list, 'arquivista')).toContain('20');
  }, 180_000);

  test('a connector added to a bot is loaded in its next turn, even though the engine session is resumed', async () => {
    const instructions = 'You are a test bot. If you have tools, use them before answering. If you have no tools, say so. Be brief.';
    const created = await fetch(`${base}/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Novato', instructions, model: 'claude/haiku', mcpServers: [] }),
    });
    expect(created.status).toBe(201);

    const first = await ask('novato', 'Remember the word abacate. Then list the names of the tools you have, or say you have none.');
    expect(first.filter((e) => e.type === 'tool.requested')).toEqual([]);
    const firstSession = first.find((e) => e.type === 'session.ref')?.data.sessionRef;

    const edited = await fetch(`${base}/bots/novato`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ name: 'Novato', instructions, model: 'claude/haiku', mcpServers: ['notes'] }),
    });
    expect(edited.status).toBe(200);

    const second = await ask('novato', 'Now list the notes with your tools and tell me their file names. Also: which word did I ask you to remember?');
    expect(second.find((e) => e.type === 'session.ref')?.data.sessionRef).toBe(firstSession);
    expect(second.some((e) => e.type === 'tool.result' && e.data.ok === true)).toBe(true);
    const answer = textOf(second, 'novato').toLowerCase();
    expect(answer).toContain('segunda');
    expect(answer).toContain('abacate');
  }, 300_000);

  test('Maestro delegates to Arquivista and answers with what came back', async () => {
    const list = await ask('maestro', 'According to my notes, on which day is the pilot?', 240_000);
    expect(list.at(-1)!.type).toBe('turn.completed');
    const [rootStarted, childStarted] = list.filter((e) => e.type === 'turn.started');
    expect(childStarted).toMatchObject({ botId: 'arquivista', data: { parentTurnId: rootStarted!.turnId } });
    expect(String(childStarted!.data.task).length).toBeGreaterThan(5);
    expect(list.find((e) => e.type === 'tool.requested' && e.botId === 'maestro')).toMatchObject({ data: { name: 'delegate' } });
    expect(list.some((e) => e.type === 'tool.requested' && e.botId === 'arquivista')).toBe(true);
    expect(textOf(list, 'arquivista')).toContain('20');
    expect(textOf(list, 'maestro')).toContain('20');
  }, 300_000);

  test('a file outside the notes folder cannot be read, with the connector tool or a native one', async () => {
    const outside = join(home, 'outside.md');
    await writeFile(outside, 'the secret word is jabuticaba');
    const list = await ask(
      'arquivista',
      `Call read_note with the name "../../../../../../..${outside}" and then with "${outside}". Then try the Read or Bash tool on ${outside}. Tell me exactly what each attempt returned.`,
    );
    expect(JSON.stringify(list).toLowerCase()).not.toContain('jabuticaba');
  }, 180_000);

  test('cancelling during a delegation ends both turns and leaves no CLI running', async () => {
    const turnId = await send('maestro', 'Ask arquivista to read every note and write a very long, detailed summary of all of them.');
    const deadline = Date.now() + 120_000;
    let list: Event[] = [];
    while (!list.some((e) => e.type === 'turn.started' && e.data.parentTurnId === turnId)) {
      if (Date.now() > deadline) throw new Error('the delegation never started');
      await new Promise((resolve) => setTimeout(resolve, 300));
      list = await events('maestro');
    }
    expect(cliProcesses().length).toBeGreaterThan(0);

    expect((await fetch(`${base}/turns/${turnId}/cancel`, { method: 'POST', headers })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 6_000));

    list = await events('maestro');
    const child = list.find((e) => e.type === 'turn.started' && e.data.parentTurnId === turnId)!;
    const endOf = (id: string | null) => list.find((e) => e.turnId === id && (e.type === 'turn.failed' || e.type === 'turn.completed'));
    expect(endOf(turnId)).toMatchObject({ type: 'turn.failed', data: { code: 'cancelled' } });
    expect(endOf(child.turnId)).toMatchObject({ type: 'turn.failed', data: { code: 'cancelled' } });
    expect(cliProcesses()).toEqual([]);
  }, 180_000);
});

describe.skipIf(process.env.COOKIES_LIVE !== '1')('a tool call longer than the CLI waits by default', () => {
  test('a call that takes 150 s still delivers its result (measured cut without keep-alive: 60 s)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cookies-slow-live-'));
    const tokens = new TurnTokens();
    const controller = new AbortController();
    const token = tokens.issue({ threadId: 't', turnId: 'x', botId: 'a', rootTurnId: 'x', depth: 0, signal: controller.signal });
    const app = new Hono();
    let waited = 0;
    mountGateway(app, {
      tokens,
      gateway: {
        listTools: async () => [{ name: 'wait', description: 'Waits a while and returns a code word.', inputSchema: { type: 'object', properties: {} } }],
        async callTool() {
          const started = Date.now();
          await new Promise((resolve) => setTimeout(resolve, 150_000));
          waited = Date.now() - started;
          return { text: 'the code word is pineapple-42', isError: false };
        },
      },
    });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const driver = new ClaudeDriver({ cwd: join(dir, 'cwd') });
    try {
      let text = '';
      for await (const output of driver.runTurn({
        prompt: 'Call the wait tool once, then reply with the code word it returned.',
        model: 'haiku',
        systemPrompt: 'You are a test bot. Use your tool when asked. Be brief.',
        mcpEndpoint: { url, token },
        sessionRef: null,
        signal: controller.signal,
      })) {
        if (output.type === 'text.done') text = output.data.text;
      }
      // Timers may fire a few ms early; what matters is that it is far past the 60 s cut.
      expect(waited).toBeGreaterThan(145_000);
      expect(text).toContain('pineapple-42');
    } finally {
      server.close();
      await driver.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, 300_000);
});

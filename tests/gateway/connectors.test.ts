import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Connectors } from '../../src/gateway/connectors.ts';
import type { McpServerEntry } from '../../src/registry/mcp-catalog.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/mcp/${name}`, import.meta.url));
const repo = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const never = new AbortController().signal;

let dir: string;
let pool: Connectors;

const entry = (name: string, args: string[], env: Record<string, string> = {}): McpServerEntry => ({
  name,
  command: process.execPath,
  args,
  env,
  description: { pt: name, en: name },
});

function open(options: { startTimeoutMs?: number } = {}) {
  pool = new Connectors(
    {
      notes: entry('notes', [repo('mcp-servers/notes.mjs')], { NOTES_DIR: repo('config/notes-sample') }),
      tools: entry('tools', [fixture('tools.mjs')], { EXTRA: 'from-catalog' }),
      silent: entry('silent', [fixture('silent.mjs')]),
      flaky: entry('flaky', [fixture('flaky.mjs'), join(dir, 'marker')]),
      stubborn: entry('stubborn', [fixture('stubborn.mjs')]),
      missing: { ...entry('missing', []), command: join(dir, 'no-such-binary') },
    },
    options,
  );
  return pool;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cookies-connectors-'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await pool?.stop();
  await rm(dir, { recursive: true, force: true });
});

describe('Connectors', () => {
  test('lists and calls the tools of the real notes server', async () => {
    const tools = await open().listTools('notes');
    expect(tools.map((t) => t.name)).toEqual(['list_notes', 'read_note']);
    expect(tools[1]).toMatchObject({ description: expect.any(String), inputSchema: { type: 'object' } });

    const outcome = await pool.callTool('notes', 'read_note', { name: 'segunda.md' }, never);
    expect(outcome.isError).toBe(false);
    expect(outcome.text.length).toBeGreaterThan(10);
  });

  test('the server is started once and reused, also by calls made at the same time', async () => {
    open();
    const [first, second] = await Promise.all([pool.callTool('tools', 'pid', {}, never), pool.callTool('tools', 'pid', {}, never)]);
    await pool.listTools('tools');
    const third = await pool.callTool('tools', 'pid', {}, never);
    expect(new Set([first.text, second.text, third.text]).size).toBe(1);
  });

  test('arguments go through as they are; a tool error comes back as an error', async () => {
    open();
    expect(await pool.callTool('tools', 'echo', { a: 1, b: ['x'] }, never)).toEqual({ text: '{"a":1,"b":["x"]}', isError: false });
    expect(await pool.callTool('tools', 'echo', 'not an object', never)).toEqual({ text: '{}', isError: false });
    expect(await pool.callTool('tools', 'fail', {}, never)).toEqual({ text: 'it broke', isError: true });
  });

  test('text parts are joined; other kinds of content are named, not passed on', async () => {
    expect(await open().callTool('tools', 'parts', {}, never)).toEqual({ text: 'one\n[image]\ntwo', isError: false });
  });

  test('the server process gets the catalog env but none of the core secrets', async () => {
    process.env.COOKIES_TOKEN = 'window-secret';
    try {
      const env = JSON.parse((await open().callTool('tools', 'env', {}, never)).text) as Record<string, string>;
      expect(env.EXTRA).toBe('from-catalog');
      expect(env.PATH).toBeTruthy();
      expect(Object.keys(env).filter((key) => key.startsWith('COOKIES_'))).toEqual([]);
    } finally {
      delete process.env.COOKIES_TOKEN;
    }
  });

  test('a server that is not in the catalog is an error, also for inherited keys', async () => {
    open();
    await expect(pool.listTools('ghost')).rejects.toThrow('unknown MCP server');
    await expect(pool.callTool('constructor', 'x', {}, never)).rejects.toThrow('unknown MCP server');
  });

  test('a command that does not exist is an error, not a crash', async () => {
    await expect(open().listTools('missing')).rejects.toThrow();
  });

  test('a server that exits at start is an error, and the next call tries again', async () => {
    open();
    await expect(pool.listTools('flaky')).rejects.toThrow();
    expect((await pool.listTools('flaky')).map((t) => t.name)).toEqual(['pid']);
  });

  test('a server that never answers at start is given up on, and its process is stopped', async () => {
    open({ startTimeoutMs: 200 });
    const started = Date.now();
    await expect(pool.listTools('silent')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test('a server that dies in the middle of a call fails that call; the next call starts a new one', async () => {
    open();
    const before = (await pool.callTool('tools', 'pid', {}, never)).text;
    await expect(pool.callTool('tools', 'die', {}, never)).rejects.toThrow();
    const after = (await pool.callTool('tools', 'pid', {}, never)).text;
    expect(after).not.toBe(before);
  });

  test('aborting a pending call rejects it at once and the server stays usable', async () => {
    open();
    const controller = new AbortController();
    const pending = pool.callTool('tools', 'hang', {}, controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toThrow();
    expect((await pool.callTool('tools', 'echo', {}, never)).text).toBe('{}');
  });

  test('stop() leaves no server process behind, not even one that ignores SIGTERM', async () => {
    open();
    const pids = [
      Number((await pool.callTool('tools', 'pid', {}, never)).text),
      Number((await pool.callTool('stubborn', 'pid', {}, never)).text),
    ];
    expect(pids.every(alive)).toBe(true);
    await pool.stop();
    expect(pids.map(alive)).toEqual([false, false]);
  }, 15_000);

  test('recycle() throws a server away so the next call starts a new process; the old one is gone', async () => {
    open();
    const before = Number((await pool.callTool('tools', 'pid', {}, never)).text);
    await pool.recycle('tools');
    expect(alive(before)).toBe(false);
    const after = Number((await pool.callTool('tools', 'pid', {}, never)).text);
    expect(after).not.toBe(before);
    await pool.recycle('never-started');
  });

  test('after stop() nothing is started again', async () => {
    open();
    await pool.stop();
    await expect(pool.listTools('tools')).rejects.toThrow('stopped');
  });
});

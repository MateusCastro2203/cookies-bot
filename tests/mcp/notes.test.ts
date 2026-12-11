import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const server = join(import.meta.dirname, '../../mcp-servers/notes.mjs');

let dir: string;
let notesDir: string;
let child: ChildProcess | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cookies-notes-'));
  notesDir = join(dir, 'notes');
  await import('node:fs/promises').then((fs) => fs.mkdir(notesDir));
  await writeFile(join(notesDir, 'terca.md'), 'Tuesday note');
  await writeFile(join(notesDir, 'segunda.md'), 'Monday note');
  await writeFile(join(notesDir, 'ignored.txt'), 'not a note');
  await writeFile(join(dir, 'outside.md'), 'SECRET outside the folder');
  await symlink(join(dir, 'outside.md'), join(notesDir, 'link.md'));
});

afterEach(async () => {
  child?.kill('SIGKILL');
  child = null;
  await rm(dir, { recursive: true, force: true });
});

type Reply = { id?: number; result?: any; error?: { code: number; message: string } };

function start(env: Record<string, string> = { NOTES_DIR: notesDir }) {
  const proc = spawn(process.execPath, [server], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  child = proc;
  const waiting = new Map<number, (reply: Reply) => void>();
  createInterface({ input: proc.stdout! }).on('line', (line) => {
    const reply = JSON.parse(line) as Reply;
    if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
  });
  let nextId = 0;
  const request = (method: string, params: unknown = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const id = (nextId += 1);
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 3_000);
      waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name: string, args: unknown = {}) => (await request('tools/call', { name, arguments: args })).result;
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  return { proc, request, call, exited };
}

const textOf = (result: any) => result.content[0].text as string;

describe('notes MCP server', () => {
  test('initialize echoes the protocol version and announces tools', async () => {
    const { request } = start();
    const reply = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    expect(reply.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes' } });
  });

  test('tools/list describes list_notes and read_note', async () => {
    const { request } = start();
    const { tools } = (await request('tools/list')).result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['list_notes', 'read_note']);
    expect(tools[1].inputSchema.required).toEqual(['name']);
  });

  test('list_notes returns only .md files that live inside the folder, sorted', async () => {
    const { call } = start();
    expect(textOf(await call('list_notes'))).toBe('segunda.md\nterca.md');
  });

  test('read_note returns the content', async () => {
    const { call } = start();
    const result = await call('read_note', { name: 'segunda.md' });
    expect(textOf(result)).toBe('Monday note');
    expect(result.isError).toBeUndefined();
  });

  test.each([
    ['../outside.md'],
    ['/etc/hosts'],
    ['notes/../../outside.md'],
    ['ignored.txt'],
    ['missing.md'],
    ['link.md'],
    ['.md'],
    [''],
    [42],
    [null],
  ])('read_note(%j) is refused without leaking anything', async (name) => {
    const { call } = start();
    const result = await call('read_note', { name });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('note not found');
  });

  test('read_note without arguments is refused', async () => {
    const { request } = start();
    const reply = await request('tools/call', { name: 'read_note' });
    expect(reply.result.isError).toBe(true);
  });

  test('a very long note is cut at 20 000 characters', async () => {
    await writeFile(join(notesDir, 'long.md'), 'x'.repeat(50_000));
    const { call } = start();
    expect(textOf(await call('read_note', { name: 'long.md' })).length).toBe(20_000);
  });

  test('an unknown tool is an error result; an unknown method is a JSON-RPC error', async () => {
    const { call, request } = start();
    expect((await call('delete_everything')).isError).toBe(true);
    expect((await request('resources/list')).error).toMatchObject({ code: -32601 });
  });

  test('garbage and notifications do not break it', async () => {
    const { proc, request } = start();
    proc.stdin!.write('this is not json\n');
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proc.stdin!.write('[1,2,3]\n');
    expect((await request('tools/list')).result.tools).toHaveLength(2);
  });

  test('it exits when its input closes', async () => {
    const { proc, exited } = start();
    proc.stdin!.end();
    expect(await exited).toBe(0);
  });

  test('without NOTES_DIR it exits with code 1', async () => {
    const { exited } = start({});
    expect(await exited).toBe(1);
  });
});

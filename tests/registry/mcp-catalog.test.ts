import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { loadMcpCatalog } from '../../src/registry/mcp-catalog.ts';

let dir: string;
const file = () => join(dir, 'mcp-servers.json');
const description = { pt: 'Notas', en: 'Notes' };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cookies-catalog-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('loadMcpCatalog', () => {
  test('a missing file is an empty catalog', async () => {
    expect(await loadMcpCatalog(file(), '/repo')).toEqual({});
  });

  test('resolves node and repo-relative paths, leaves the rest alone', async () => {
    await writeFile(
      file(),
      JSON.stringify({
        notes: {
          description,
          command: 'node',
          args: ['mcp-servers/notes.mjs', '--flag', './local.js', 'plain'],
          env: { NOTES_DIR: 'config/notes-sample', MODE: 'read' },
        },
      }),
    );
    expect(await loadMcpCatalog(file(), '/repo')).toEqual({
      notes: {
        name: 'notes',
        description,
        command: process.execPath,
        args: ['/repo/mcp-servers/notes.mjs', '--flag', '/repo/local.js', 'plain'],
        env: { NOTES_DIR: '/repo/config/notes-sample', MODE: 'read' },
      },
    });
  });

  test('args and env are optional', async () => {
    await writeFile(file(), JSON.stringify({ tool: { description, command: '/bin/tool' } }));
    expect((await loadMcpCatalog(file(), '/repo')).tool).toMatchObject({ command: '/bin/tool', args: [], env: {} });
  });

  test.each([
    ['a name with capitals', { Notes: { description, command: 'node' } }],
    ['a name starting with a dash', { '-x': { description, command: 'node' } }],
    ['a missing command', { notes: { description } }],
    ['a missing description', { notes: { command: 'node' } }],
    ['an unknown field', { notes: { description, command: 'node', shell: true } }],
    ['a list instead of an object', [1, 2]],
  ])('refuses %s', async (_name, content) => {
    await writeFile(file(), JSON.stringify(content));
    await expect(loadMcpCatalog(file(), '/repo')).rejects.toThrow(/mcp-servers\.json/);
  });

  test('refuses a file that is not JSON', async () => {
    await writeFile(file(), '{ nope');
    await expect(loadMcpCatalog(file(), '/repo')).rejects.toThrow(/mcp-servers\.json/);
  });
});

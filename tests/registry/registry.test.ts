import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  BotLimitError,
  BotRegistry,
  InvalidBotError,
  UnknownBotError,
  type BotConfig,
  type BotInput,
} from '../../src/registry/registry.ts';

const defaults: BotConfig[] = [
  { id: 'biscoito', name: 'Biscoito', instructions: 'be nice', model: 'claude/haiku', mcpServers: [], internalTools: [] },
  { id: 'farelo', name: 'Farelo', instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] },
];
const engines = () => ({ fake: ['fast', 'careful'], claude: ['haiku', 'sonnet'] });
const valid: BotInput = { name: 'Helper', instructions: 'help', model: 'fake/fast', mcpServers: ['notes'], internalTools: [] };

let dir: string;
const file = () => join(dir, 'bots.json');
const open = (overrides: Partial<Parameters<typeof BotRegistry.open>[0]> = {}) =>
  BotRegistry.open({ file: file(), defaults, engines, mcpServers: ['notes', 'other'], ...overrides });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cookies-registry-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('BotRegistry.open', () => {
  test('a missing file is created with the defaults', async () => {
    const registry = await open();
    expect(registry.list()).toEqual(defaults);
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ version: 1, bots: defaults, retiredIds: [] });
  });

  test('an existing file wins over the defaults', async () => {
    const mine = [{ id: 'x', name: 'Mine', instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] }];
    await writeFile(file(), JSON.stringify({ version: 1, bots: mine }));
    expect((await open()).list()).toEqual(mine);
  });

  test.each([
    ['cut-off JSON', '{"version":1,"bots":[{"id":"x","na'],
    ['the wrong shape', JSON.stringify({ version: 1, bots: [{ id: 'x' }] })],
    ['an unknown version', JSON.stringify({ version: 99, bots: [] })],
    ['a bot id that could escape a path', JSON.stringify({ version: 1, bots: [{ id: '../x', name: 'n', instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] }] })],
    ['two bots with the same id', JSON.stringify({ version: 1, bots: [defaults[0], defaults[0]] })],
  ])('a file with %s is set aside as .broken and the defaults are used', async (_name, content) => {
    await writeFile(file(), content);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const registry = await open();

    expect(registry.list()).toEqual(defaults);
    expect(await readFile(`${file()}.broken`, 'utf8')).toBe(content);
    expect(logged).toHaveBeenCalled();
  });

  test('a bot whose engine or MCP server no longer exists is still listed', async () => {
    const stale = [{ id: 'old', name: 'Old', instructions: '', model: 'gone/model', mcpServers: ['vanished'], internalTools: [] }];
    await writeFile(file(), JSON.stringify({ version: 1, bots: stale }));
    expect((await open()).list()).toEqual(stale);
  });
});

describe('BotRegistry create, update, remove', () => {
  test('create returns the bot with a generated id, lists it last and persists it', async () => {
    const registry = await open();
    const bot = await registry.create(valid);

    expect(bot).toEqual({ id: 'helper', ...valid });
    expect(registry.list().at(-1)).toEqual(bot);
    expect(registry.get('helper')).toEqual(bot);
    expect((await open()).get('helper')).toEqual(bot);
  });

  test.each([
    ['Café com Leite!', 'cafe-com-leite'],
    ['  Spaces   around  ', 'spaces-around'],
    ['!!!', 'bot'],
    ['日本語', 'bot'],
    ['A'.repeat(40), 'a'.repeat(40)],
  ])('the name %j becomes the id %j', async (name, id) => {
    expect((await (await open()).create({ ...valid, name })).id).toBe(id);
  });

  test('ids stay unique when names collide after simplification', async () => {
    const registry = await open();
    const first = await registry.create({ ...valid, name: 'Café' });
    const second = await registry.create({ ...valid, name: 'Cafe!' });
    expect([first.id, second.id]).toEqual(['cafe', 'cafe-2']);
  });

  test('the name is trimmed', async () => {
    expect((await (await open()).create({ ...valid, name: '  Helper  ' })).name).toBe('Helper');
  });

  test.each([
    ['name', { name: '' }],
    ['name', { name: '   ' }],
    ['name', { name: 'x'.repeat(41) }],
    ['name', { name: 'BISCOITO' }],
    ['instructions', { instructions: 'x'.repeat(20_001) }],
    ['model', { model: 'fake' }],
    ['model', { model: 'nope/fast' }],
    ['model', { model: 'fake/huge' }],
    ['model', { model: '/fast' }],
    ['mcpServers', { mcpServers: ['missing'], internalTools: [] }],
    ['mcpServers', { mcpServers: ['notes', 'notes'], internalTools: [] }],
  ])('create refuses a bad %s (%j)', async (field, change) => {
    const registry = await open();
    const error = await registry.create({ ...valid, ...change }).catch((e) => e);
    expect(error).toBeInstanceOf(InvalidBotError);
    expect(error.field).toBe(field);
    expect(registry.list()).toEqual(defaults);
  });

  test('update changes everything but the id and persists', async () => {
    const registry = await open();
    const updated = await registry.update('biscoito', { name: 'Bolacha', instructions: 'new', model: 'fake/careful', mcpServers: ['other'], internalTools: [] });

    expect(updated).toEqual({ id: 'biscoito', name: 'Bolacha', instructions: 'new', model: 'fake/careful', mcpServers: ['other'], internalTools: [] });
    expect(registry.list()[0]).toEqual(updated);
    expect((await open()).get('biscoito')).toEqual(updated);
  });

  test('update may keep the bot own name but not take another bot name', async () => {
    const registry = await open();
    await expect(registry.update('biscoito', { ...valid, name: 'biscoito' })).resolves.toMatchObject({ name: 'biscoito' });
    await expect(registry.update('biscoito', { ...valid, name: 'Farelo' })).rejects.toMatchObject({ field: 'name' });
  });

  test('update and remove of an unknown bot throw UnknownBotError', async () => {
    const registry = await open();
    await expect(registry.update('ghost', valid)).rejects.toBeInstanceOf(UnknownBotError);
    await expect(registry.remove('ghost')).rejects.toBeInstanceOf(UnknownBotError);
  });

  test('remove deletes and persists', async () => {
    const registry = await open();
    await registry.remove('biscoito');
    expect(registry.get('biscoito')).toBeNull();
    expect((await open()).list().map((b) => b.id)).toEqual(['farelo']);
  });

  test('an emptied registry stays empty on reopen: defaults are only for the first run', async () => {
    const registry = await open();
    await registry.remove('biscoito');
    await registry.remove('farelo');
    expect((await open()).list()).toEqual([]);
  });

  test('the id of a deleted bot is never given to another bot, even after reopening', async () => {
    const registry = await open();
    expect((await registry.create({ ...valid, name: 'Teste' })).id).toBe('teste');
    await registry.remove('teste');

    expect((await registry.create({ ...valid, name: 'Teste' })).id).toBe('teste-2');
    await registry.remove('teste-2');

    const reopened = await open();
    expect((await reopened.create({ ...valid, name: 'Teste' })).id).toBe('teste-3');
    expect(JSON.parse(await readFile(file(), 'utf8')).retiredIds).toEqual(['teste', 'teste-2']);
  });

  test('a file written before retired ids existed still opens', async () => {
    await writeFile(file(), JSON.stringify({ version: 1, bots: defaults }));
    const registry = await open();
    await registry.remove('farelo');
    expect((await registry.create({ ...valid, name: 'Farelo' })).id).toBe('farelo-2');
  });

  test('update and remove run a last-moment check and change nothing when it throws', async () => {
    const registry = await open();
    const refuse = () => {
      throw new Error('busy');
    };
    await expect(registry.update('biscoito', valid, refuse)).rejects.toThrow('busy');
    await expect(registry.remove('biscoito', refuse)).rejects.toThrow('busy');
    expect((await open()).list()).toEqual(defaults);
    await expect(registry.remove('biscoito', () => {})).resolves.toBeUndefined();
  });

  test.each(['constructor/x', '__proto__/x', 'toString/x'])('the model %j is refused as invalid, not as a crash', async (model) => {
    await expect((await open()).create({ ...valid, model })).rejects.toBeInstanceOf(InvalidBotError);
  });

  test('a bot may be given internal tools; they default to none', async () => {
    const registry = await open();
    expect((await registry.create(valid)).internalTools).toEqual([]);
    const maestro = await registry.create({ ...valid, name: 'Maestro', internalTools: ['delegate', 'read_thread'] });
    expect(maestro.internalTools).toEqual(['delegate', 'read_thread']);
    expect((await open()).get('maestro')!.internalTools).toEqual(['delegate', 'read_thread']);
    expect((await registry.update('maestro', { ...valid, name: 'Maestro' })).internalTools).toEqual([]);
  });

  test.each([[['fly']], [['delegate', 'delegate']], ['delegate'], [[1]]])('internalTools %j is refused', async (internalTools) => {
    const error = await (await open()).create({ ...valid, internalTools: internalTools as never }).catch((e) => e);
    expect(error).toBeInstanceOf(InvalidBotError);
    expect(error.field).toBe('internalTools');
  });

  test('a file written before internal tools existed opens with none', async () => {
    await writeFile(file(), JSON.stringify({ version: 1, bots: [{ id: 'x', name: 'X', instructions: '', model: 'fake/fast', mcpServers: [], internalTools: [] }] }));
    expect((await open()).get('x')!.internalTools).toEqual([]);
  });

  test('at most 50 bots', async () => {
    const registry = await open({ defaults: [] });
    for (let i = 0; i < 50; i += 1) await registry.create({ ...valid, name: `Bot ${i}` });
    await expect(registry.create({ ...valid, name: 'One too many' })).rejects.toBeInstanceOf(BotLimitError);
  });

  test('20 simultaneous creates are all kept, with distinct ids', async () => {
    const registry = await open({ defaults: [] });
    await Promise.all(Array.from({ length: 20 }, (_, i) => registry.create({ ...valid, name: `Bot ${i}` })));

    const reopened = (await open()).list();
    expect(reopened).toHaveLength(20);
    expect(new Set(reopened.map((b) => b.id)).size).toBe(20);
  });

  test('no temporary file is left behind', async () => {
    const registry = await open();
    await registry.create(valid);
    await registry.remove('helper');
    expect(await readdir(dir)).toEqual(['bots.json']);
  });

  test('list returns copies: changing them does not change the registry', async () => {
    const registry = await open();
    registry.list()[0]!.name = 'Hacked';
    registry.get('biscoito')!.mcpServers.push('x');
    expect(registry.get('biscoito')).toEqual(defaults[0]);
  });

  test('when the file cannot be written, the change is not kept in memory either', async () => {
    const registry = await open();
    await rm(dir, { recursive: true, force: true });
    await expect(registry.create(valid)).rejects.toThrow();
    expect(registry.list()).toEqual(defaults);
  });
});

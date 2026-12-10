import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeEvent } from '../../src/core/events.ts';
import { InvalidThreadIdError, resolveHome, ThreadStore } from '../../src/core/store.ts';

let root: string;
let home: string;
let store: ThreadStore;

const delta = (threadId: string, text: string) =>
  makeEvent('text.delta', { threadId, turnId: 't1', botId: 'a' }, { text });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cookies-store-'));
  home = join(root, 'home');
  store = new ThreadStore(home);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ThreadStore', () => {
  test('append followed by read returns the events in order', async () => {
    const events = [delta('dm-a', 'one'), delta('dm-a', 'two'), delta('dm-a', 'three')];
    for (const e of events) await store.append(e);

    expect(await store.read('dm-a')).toEqual(events);
  });

  test('writes one JSON line per event, ending in a newline', async () => {
    await store.append(delta('dm-a', 'one'));
    await store.append(delta('dm-a', 'two'));

    const raw = await readFile(join(home, 'threads', 'dm-a.ndjson'), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.trimEnd().split('\n')).toHaveLength(2);
  });

  test('reading a thread that does not exist returns []', async () => {
    expect(await store.read('never-existed')).toEqual([]);
  });

  test('different threads live in separate files', async () => {
    const a = delta('dm-a', 'for a');
    const b = delta('dm-b', 'for b');
    await store.append(a);
    await store.append(b);

    expect(await store.read('dm-a')).toEqual([a]);
    expect(await store.read('dm-b')).toEqual([b]);
  });

  test('concurrent appends to the same thread do not interleave', async () => {
    const events = Array.from({ length: 50 }, (_, i) => delta('dm-a', `chunk ${i}`));

    await Promise.all(events.map((e) => store.append(e)));

    expect(await store.read('dm-a')).toEqual(events);
  });

  test('text with newlines, accents and emoji comes back identical', async () => {
    const e = delta('dm-a', 'line 1\nlinha 2 — ação 🍪');
    await store.append(e);

    expect(await store.read('dm-a')).toEqual([e]);
  });

  test('a truncated last line is ignored', async () => {
    const events = [delta('dm-a', 'one'), delta('dm-a', 'two')];
    for (const e of events) await store.append(e);
    await appendFile(join(home, 'threads', 'dm-a.ndjson'), '{"id":"x","ty');

    expect(await store.read('dm-a')).toEqual(events);
  });

  test('after a truncated line, the next append is still readable', async () => {
    const before = delta('dm-a', 'before');
    await store.append(before);
    await appendFile(join(home, 'threads', 'dm-a.ndjson'), '{"id":"x","ty');

    const after = delta('dm-a', 'after');
    await new ThreadStore(home).append(after);

    expect(await store.read('dm-a')).toEqual([before, after]);
  });

  test('an invalid line in the middle is ignored and the rest come back', async () => {
    const a = delta('dm-a', 'a');
    const b = delta('dm-a', 'b');
    await mkdir(join(home, 'threads'), { recursive: true });
    await writeFile(
      join(home, 'threads', 'dm-a.ndjson'),
      [JSON.stringify(a), 'this is not json', '{"type":"unknown"}', '', JSON.stringify(b)].join('\n') + '\n',
    );

    expect(await store.read('dm-a')).toEqual([a, b]);
  });

  test.each(['../x', 'a/b', '', 'A', '..', 'a\\b', 'a.ndjson'])(
    'threadId %j throws InvalidThreadIdError on read',
    async (id) => {
      await expect(store.read(id)).rejects.toBeInstanceOf(InvalidThreadIdError);
    },
  );

  test.each(['../x', 'a/b', '', 'A'])('threadId %j throws InvalidThreadIdError on append', async (id) => {
    const e = { ...delta('dm-a', 'x'), threadId: id };
    await expect(store.append(e)).rejects.toBeInstanceOf(InvalidThreadIdError);
  });

  test('no file is created outside home', async () => {
    const before = await readdir(root);
    await store.append({ ...delta('dm-a', 'x'), threadId: '../escape' }).catch(() => {});
    await store.read('../escape').catch(() => {});

    expect(await readdir(root)).toEqual(before);
    expect(await readdir(dirname(root))).not.toContain('escape.ndjson');
  });

  test('listThreads returns only valid ids, without extension, sorted', async () => {
    await store.append(delta('dm-b', 'x'));
    await store.append(delta('dm-a', 'x'));
    await writeFile(join(home, 'threads', 'JUNK.txt'), 'x');
    await writeFile(join(home, 'threads', 'Invalid.ndjson'), 'x');

    expect(await store.listThreads()).toEqual(['dm-a', 'dm-b']);
  });

  test('listThreads with no threads returns []', async () => {
    expect(await store.listThreads()).toEqual([]);
  });
});

describe('resolveHome', () => {
  test('uses COOKIES_HOME when set', () => {
    expect(resolveHome({ COOKIES_HOME: '/tmp/elsewhere' })).toBe('/tmp/elsewhere');
  });

  test('falls back to ~/.cookies-bot without COOKIES_HOME', () => {
    expect(resolveHome({})).toBe(join(homedir(), '.cookies-bot'));
  });

  test('a blank COOKIES_HOME is treated as missing', () => {
    expect(resolveHome({ COOKIES_HOME: '  ' })).toBe(join(homedir(), '.cookies-bot'));
  });
});

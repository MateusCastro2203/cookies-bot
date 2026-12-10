import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeEvent } from '../../src/core/events.ts';
import { InvalidThreadIdError, resolveHome, ThreadStore } from '../../src/core/store.ts';

let raiz: string;
let home: string;
let store: ThreadStore;

const delta = (threadId: string, text: string) =>
  makeEvent('text.delta', { threadId, turnId: 't1', botId: 'a' }, { text });

beforeEach(async () => {
  raiz = await mkdtemp(join(tmpdir(), 'cookies-store-'));
  home = join(raiz, 'home');
  store = new ThreadStore(home);
});

afterEach(async () => {
  await rm(raiz, { recursive: true, force: true });
});

describe('ThreadStore', () => {
  test('append seguido de read devolve os eventos na ordem', async () => {
    const eventos = [delta('dm-a', 'um'), delta('dm-a', 'dois'), delta('dm-a', 'três')];
    for (const e of eventos) await store.append(e);

    expect(await store.read('dm-a')).toEqual(eventos);
  });

  test('grava uma linha JSON por evento, terminada em quebra de linha', async () => {
    await store.append(delta('dm-a', 'um'));
    await store.append(delta('dm-a', 'dois'));

    const bruto = await readFile(join(home, 'threads', 'dm-a.ndjson'), 'utf8');
    expect(bruto.endsWith('\n')).toBe(true);
    expect(bruto.trimEnd().split('\n')).toHaveLength(2);
  });

  test('read de thread inexistente devolve []', async () => {
    expect(await store.read('nunca-existiu')).toEqual([]);
  });

  test('threads diferentes ficam em arquivos separados', async () => {
    const a = delta('dm-a', 'para a');
    const b = delta('dm-b', 'para b');
    await store.append(a);
    await store.append(b);

    expect(await store.read('dm-a')).toEqual([a]);
    expect(await store.read('dm-b')).toEqual([b]);
  });

  test('appends concorrentes na mesma thread não se misturam', async () => {
    const eventos = Array.from({ length: 50 }, (_, i) => delta('dm-a', `pedaço ${i}`));

    await Promise.all(eventos.map((e) => store.append(e)));

    expect(await store.read('dm-a')).toEqual(eventos);
  });

  test('texto com quebra de linha e acento volta idêntico', async () => {
    const e = delta('dm-a', 'linha 1\nlinha 2 — ação 🍪');
    await store.append(e);

    expect(await store.read('dm-a')).toEqual([e]);
  });

  test('linha final cortada é ignorada', async () => {
    const eventos = [delta('dm-a', 'um'), delta('dm-a', 'dois')];
    for (const e of eventos) await store.append(e);
    await appendFile(join(home, 'threads', 'dm-a.ndjson'), '{"id":"x","ty');

    expect(await store.read('dm-a')).toEqual(eventos);
  });

  test('depois de uma linha cortada, o próximo append continua legível', async () => {
    const antes = delta('dm-a', 'antes');
    await store.append(antes);
    await appendFile(join(home, 'threads', 'dm-a.ndjson'), '{"id":"x","ty');

    const depois = delta('dm-a', 'depois');
    await new ThreadStore(home).append(depois);

    expect(await store.read('dm-a')).toEqual([antes, depois]);
  });

  test('linha inválida no meio é ignorada e as demais voltam', async () => {
    const a = delta('dm-a', 'a');
    const b = delta('dm-a', 'b');
    await mkdir(join(home, 'threads'), { recursive: true });
    await writeFile(
      join(home, 'threads', 'dm-a.ndjson'),
      [JSON.stringify(a), 'isto não é json', '{"type":"desconhecido"}', '', JSON.stringify(b)].join('\n') + '\n',
    );

    expect(await store.read('dm-a')).toEqual([a, b]);
  });

  test.each(['../x', 'a/b', '', 'A', '..', 'a\\b', 'a.ndjson'])(
    'threadId %j lança InvalidThreadIdError em read',
    async (id) => {
      await expect(store.read(id)).rejects.toBeInstanceOf(InvalidThreadIdError);
    },
  );

  test.each(['../x', 'a/b', '', 'A'])('threadId %j lança InvalidThreadIdError em append', async (id) => {
    const e = { ...delta('dm-a', 'x'), threadId: id };
    await expect(store.append(e)).rejects.toBeInstanceOf(InvalidThreadIdError);
  });

  test('nenhum arquivo é criado fora de home', async () => {
    const antes = await readdir(raiz);
    await store.append({ ...delta('dm-a', 'x'), threadId: '../fuga' }).catch(() => {});
    await store.read('../fuga').catch(() => {});

    expect(await readdir(raiz)).toEqual(antes);
    expect(await readdir(dirname(raiz))).not.toContain('fuga.ndjson');
  });

  test('listThreads devolve só ids válidos, sem extensão, em ordem', async () => {
    await store.append(delta('dm-b', 'x'));
    await store.append(delta('dm-a', 'x'));
    await writeFile(join(home, 'threads', 'LIXO.txt'), 'x');
    await writeFile(join(home, 'threads', 'Invalido.ndjson'), 'x');

    expect(await store.listThreads()).toEqual(['dm-a', 'dm-b']);
  });

  test('listThreads sem nenhuma thread devolve []', async () => {
    expect(await store.listThreads()).toEqual([]);
  });
});

describe('resolveHome', () => {
  test('usa COOKIES_HOME quando definido', () => {
    expect(resolveHome({ COOKIES_HOME: '/tmp/outro' })).toBe('/tmp/outro');
  });

  test('sem COOKIES_HOME cai em ~/.cookies-bot', () => {
    expect(resolveHome({})).toBe(join(homedir(), '.cookies-bot'));
  });

  test('COOKIES_HOME vazio é tratado como ausente', () => {
    expect(resolveHome({ COOKIES_HOME: '  ' })).toBe(join(homedir(), '.cookies-bot'));
  });
});

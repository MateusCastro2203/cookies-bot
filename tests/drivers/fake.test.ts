import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { DriverOutput, TurnInput } from '../../src/drivers/driver.ts';
import { FakeDriver, loadFakeScript, type FakeScript } from '../../src/drivers/fake.ts';

const script: FakeScript = {
  delayMs: 0,
  replies: [
    { match: '^oi', chunks: ['Olá', ', ', 'tudo bem?'] },
    { match: '^!erro', chunks: ['começando…'], error: 'falha roteirizada' },
    { match: '^!seco', error: 'falha sem texto' },
    { match: 'oi', chunks: ['não devia chegar aqui'] },
  ],
};

function entrada(prompt: string, extra: Partial<TurnInput> = {}): TurnInput {
  return {
    prompt,
    model: 'rapido',
    systemPrompt: '',
    mcpEndpoint: null,
    sessionRef: null,
    signal: new AbortController().signal,
    ...extra,
  };
}

async function coletar(it: AsyncIterable<DriverOutput>) {
  const saidas: DriverOutput[] = [];
  let erro: unknown = null;
  try {
    for await (const s of it) saidas.push(s);
  } catch (e) {
    erro = e;
  }
  return { saidas, erro };
}

describe('FakeDriver', () => {
  test('emite deltas, depois done com o texto inteiro, depois usage', async () => {
    const { saidas, erro } = await coletar(new FakeDriver(script).runTurn(entrada('oi, bot')));

    expect(erro).toBeNull();
    expect(saidas).toEqual([
      { type: 'text.delta', data: { text: 'Olá' } },
      { type: 'text.delta', data: { text: ', ' } },
      { type: 'text.delta', data: { text: 'tudo bem?' } },
      { type: 'text.done', data: { text: 'Olá, tudo bem?' } },
      { type: 'turn.usage', data: { inputTokens: 2, outputTokens: 3 } },
    ]);
  });

  test('a primeira resposta que casa vence', async () => {
    const { saidas } = await coletar(new FakeDriver(script).runTurn(entrada('oi')));
    expect(saidas.at(-2)).toEqual({ type: 'text.done', data: { text: 'Olá, tudo bem?' } });
  });

  test('sem resposta roteirizada ecoa o prompt com o modelo, palavra por palavra', async () => {
    const { saidas } = await coletar(new FakeDriver(script).runTurn(entrada('bom dia')));

    const deltas = saidas.filter((s) => s.type === 'text.delta').map((s) => s.data.text);
    expect(deltas.join('')).toBe('[fake/rapido] bom dia');
    expect(deltas.length).toBe(3);
    expect(saidas.at(-2)).toEqual({ type: 'text.done', data: { text: '[fake/rapido] bom dia' } });
  });

  test('o eco usa o modelo recebido na entrada', async () => {
    const { saidas } = await coletar(
      new FakeDriver(script).runTurn(entrada('teste', { model: 'caprichado' })),
    );
    expect(saidas.at(-2)).toEqual({ type: 'text.done', data: { text: '[fake/caprichado] teste' } });
  });

  test('entrada com error emite o primeiro pedaço e lança', async () => {
    const { saidas, erro } = await coletar(new FakeDriver(script).runTurn(entrada('!erro agora')));

    expect(saidas).toEqual([{ type: 'text.delta', data: { text: 'começando…' } }]);
    expect(erro).toBeInstanceOf(Error);
    expect((erro as Error).message).toBe('falha roteirizada');
  });

  test('entrada com error e sem chunks lança sem emitir nada', async () => {
    const { saidas, erro } = await coletar(new FakeDriver(script).runTurn(entrada('!seco')));

    expect(saidas).toEqual([]);
    expect((erro as Error).message).toBe('falha sem texto');
  });

  test('abortar no meio para a emissão e lança AbortError', async () => {
    const longo: FakeScript = {
      delayMs: 5,
      replies: [{ match: '.', chunks: Array.from({ length: 40 }, (_, i) => `p${i} `) }],
    };
    const controle = new AbortController();
    const saidas: DriverOutput[] = [];
    let erro: unknown = null;

    try {
      for await (const s of new FakeDriver(longo).runTurn(entrada('vai', { signal: controle.signal }))) {
        saidas.push(s);
        if (saidas.length === 2) controle.abort();
      }
    } catch (e) {
      erro = e;
    }

    expect((erro as Error).name).toBe('AbortError');
    expect(saidas.length).toBeLessThan(5);
    expect(saidas.some((s) => s.type === 'text.done')).toBe(false);
  });

  test('sinal já abortado lança AbortError sem emitir nada', async () => {
    const controle = new AbortController();
    controle.abort();
    const { saidas, erro } = await coletar(
      new FakeDriver(script).runTurn(entrada('oi', { signal: controle.signal })),
    );

    expect(saidas).toEqual([]);
    expect((erro as Error).name).toBe('AbortError');
  });

  test('probe diz instalado, logado e lista os dois modelos', async () => {
    expect(await new FakeDriver(script).probe()).toEqual({
      instalado: true,
      logado: true,
      modelos: ['rapido', 'caprichado'],
    });
  });

  test('id é fake', () => {
    expect(new FakeDriver(script).id).toBe('fake');
  });

  test('regex inválida no roteiro é recusada na construção', () => {
    expect(() => new FakeDriver({ delayMs: 0, replies: [{ match: '(' , chunks: ['x'] }] })).toThrow();
  });
});

describe('loadFakeScript', () => {
  const caminho = join(import.meta.dirname, '../../config/fake-script.json');

  test('carrega o roteiro padrão do projeto', async () => {
    const carregado = await loadFakeScript(caminho);
    expect(carregado.delayMs).toBe(40);
    expect(carregado.replies.length).toBeGreaterThanOrEqual(3);
  });

  test('o roteiro padrão tem resposta longa para "conta" e erro para "!erro"', async () => {
    const carregado = await loadFakeScript(caminho);
    const conta = carregado.replies.find((r) => new RegExp(r.match).test('conta uma história'));
    const erro = carregado.replies.find((r) => new RegExp(r.match).test('!erro'));

    expect(conta?.chunks?.length).toBeGreaterThanOrEqual(30);
    expect(erro).toMatchObject({ chunks: ['começando…'], error: 'falha roteirizada' });
  });

  test('arquivo com formato errado é recusado', async () => {
    await expect(loadFakeScript(join(import.meta.dirname, '../../package.json'))).rejects.toThrow();
  });
});

// Driver falso: responde conforme um roteiro, sem chamar modelo nenhum.
// Serve para testar o núcleo de forma determinística e para ter um engine
// sempre disponível enquanto os reais não estão ligados.

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Driver, DriverOutput, ProbeResult, TurnInput } from './driver.ts';

const scriptSchema = z.strictObject({
  delayMs: z.number().int().nonnegative(),
  replies: z.array(
    z.strictObject({
      /** Regex testada contra o prompt; a primeira entrada que casa vence. */
      match: z.string().min(1),
      chunks: z.array(z.string()).optional(),
      /** Se presente, o turno falha com esta mensagem depois do primeiro pedaço. */
      error: z.string().optional(),
    }),
  ),
});

export type FakeScript = z.infer<typeof scriptSchema>;

export async function loadFakeScript(path: string): Promise<FakeScript> {
  return scriptSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

function erroDeAbort(): DOMException {
  return new DOMException('turno cancelado', 'AbortError');
}

/** Espera `ms`, rejeitando com AbortError assim que o sinal abortar. */
function esperar(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(erroDeAbort());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const aoAbortar = () => {
      clearTimeout(timer);
      reject(erroDeAbort());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aoAbortar);
      resolve();
    }, ms);
    signal.addEventListener('abort', aoAbortar, { once: true });
  });
}

function contarPalavras(texto: string): number {
  return texto.split(/\s+/).filter(Boolean).length;
}

export class FakeDriver implements Driver {
  readonly id = 'fake';
  private readonly delayMs: number;
  private readonly respostas: Array<{ regex: RegExp; chunks: string[]; error: string | null }>;

  constructor(script: FakeScript) {
    this.delayMs = script.delayMs;
    this.respostas = script.replies.map((r) => ({
      regex: new RegExp(r.match),
      chunks: r.chunks ?? [],
      error: r.error ?? null,
    }));
  }

  async probe(): Promise<ProbeResult> {
    return { instalado: true, logado: true, modelos: ['rapido', 'caprichado'] };
  }

  async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
    const { signal } = input;
    if (signal.aborted) throw erroDeAbort();

    const roteirizada = this.respostas.find((r) => r.regex.test(input.prompt));
    const chunks = roteirizada
      ? roteirizada.chunks
      : (`[fake/${input.model}] ${input.prompt}`.match(/\s*\S+/g) ?? []);
    const erro = roteirizada?.error ?? null;

    let texto = '';
    for (const [i, pedaco] of chunks.entries()) {
      if (i > 0) await esperar(this.delayMs, signal);
      if (signal.aborted) throw erroDeAbort();
      texto += pedaco;
      yield { type: 'text.delta', data: { text: pedaco } };
      if (erro !== null) throw new Error(erro);
    }
    if (erro !== null) throw new Error(erro);
    if (signal.aborted) throw erroDeAbort();

    yield { type: 'text.done', data: { text: texto } };
    yield {
      type: 'turn.usage',
      data: { inputTokens: contarPalavras(input.prompt), outputTokens: contarPalavras(texto) },
    };
  }
}

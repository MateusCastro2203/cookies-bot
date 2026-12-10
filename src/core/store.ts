// Store: um arquivo NDJSON por thread, só com append.
// O arquivo é a fonte da verdade; o estado de uma conversa é sempre
// reconstruído relendo e dobrando estes eventos (ver fold.ts).

import { appendFile, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEvent, THREAD_ID_RE, type CanonicalEvent } from './events.ts';

const EXT = '.ndjson';

export class InvalidThreadIdError extends Error {
  constructor(threadId: unknown) {
    super(`id de thread inválido: ${JSON.stringify(threadId)}`);
    this.name = 'InvalidThreadIdError';
  }
}

/** Pasta de dados do Cookies-Bot: `COOKIES_HOME` ou `~/.cookies-bot`. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const definido = env.COOKIES_HOME?.trim();
  return definido ? definido : join(homedir(), '.cookies-bot');
}

function naoExiste(erro: unknown): boolean {
  return (erro as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export class ThreadStore {
  private readonly dir: string;
  /** Fim da fila de escrita de cada thread; garante que appends não se intercalam. */
  private readonly filas = new Map<string, Promise<void>>();
  /** Threads cujo fim de arquivo já foi conferido nesta execução. */
  private readonly conferidas = new Set<string>();

  constructor(home: string) {
    this.dir = join(home, 'threads');
  }

  /** O id é validado antes de virar caminho: é ele que impede escrever fora de `home`. */
  private caminho(threadId: string): string {
    if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) {
      throw new InvalidThreadIdError(threadId);
    }
    return join(this.dir, threadId + EXT);
  }

  async append(e: CanonicalEvent): Promise<void> {
    const arquivo = this.caminho(e.threadId);
    const linha = JSON.stringify(e) + '\n';

    const anterior = this.filas.get(e.threadId) ?? Promise.resolve();
    const escrita = anterior.then(() => this.escrever(e.threadId, arquivo, linha));
    // A fila segue mesmo se esta escrita falhar; quem chamou recebe o erro por `escrita`.
    const fim = escrita.catch(() => {});
    this.filas.set(e.threadId, fim);
    void fim.then(() => {
      if (this.filas.get(e.threadId) === fim) this.filas.delete(e.threadId);
    });
    return escrita;
  }

  private async escrever(threadId: string, arquivo: string, linha: string): Promise<void> {
    let prefixo = '';
    if (!this.conferidas.has(threadId)) {
      await mkdir(this.dir, { recursive: true });
      // Se a execução anterior morreu no meio de uma linha, começa numa linha nova
      // para o evento seguinte não se colar ao pedaço cortado.
      if (await terminaSemQuebra(arquivo)) prefixo = '\n';
      this.conferidas.add(threadId);
    }
    await appendFile(arquivo, prefixo + linha, 'utf8');
  }

  async read(threadId: string): Promise<CanonicalEvent[]> {
    const arquivo = this.caminho(threadId);
    let bruto: string;
    try {
      bruto = await readFile(arquivo, 'utf8');
    } catch (erro) {
      if (naoExiste(erro)) return [];
      throw erro;
    }

    const eventos: CanonicalEvent[] = [];
    for (const linha of bruto.split('\n')) {
      if (linha.trim() === '') continue;
      try {
        eventos.push(parseEvent(JSON.parse(linha)));
      } catch {
        // Linha cortada ou de formato desconhecido: fica no arquivo, não entra no estado.
      }
    }
    return eventos;
  }

  async listThreads(): Promise<string[]> {
    let nomes: string[];
    try {
      nomes = await readdir(this.dir);
    } catch (erro) {
      if (naoExiste(erro)) return [];
      throw erro;
    }
    return nomes
      .filter((n) => n.endsWith(EXT))
      .map((n) => n.slice(0, -EXT.length))
      .filter((id) => THREAD_ID_RE.test(id))
      .sort();
  }
}

async function terminaSemQuebra(arquivo: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(arquivo, 'r');
  } catch (erro) {
    if (naoExiste(erro)) return false;
    throw erro;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const ultimo = Buffer.alloc(1);
    await handle.read(ultimo, 0, 1, size - 1);
    return ultimo[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}

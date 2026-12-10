// Event bus: o ponto único por onde todo evento canônico passa.
// Quem produz (harness) chama publish; quem consome (SSE, testes, mais tarde
// o gateway) chama subscribe. Produtor e consumidor não se conhecem.
//
// TAREFA 2 — corpo escrito pelo Mateus. Os testes em tests/core/bus.test.ts
// dizem o comportamento exigido. Rode: pnpm test tests/core/bus.test.ts

import type { CanonicalEvent } from './events.ts';

export type Listener = (e: CanonicalEvent) => void;

export class EventBus {
  /** Entrega o evento a todos os inscritos, de forma síncrona, na ordem de inscrição. */
  publish(e: CanonicalEvent): void {
    throw new Error('TODO Mateus');
  }

  /** Inscreve `fn` e devolve a função que cancela essa inscrição. */
  subscribe(fn: Listener): () => void {
    throw new Error('TODO Mateus');
  }

  /** Quantas inscrições estão ativas agora. */
  get listenerCount(): number {
    throw new Error('TODO Mateus');
  }
}

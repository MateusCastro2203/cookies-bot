// Contrato de driver: a única coisa que o núcleo sabe sobre um engine.
// Cada engine (claude, codex, fake…) fala um protocolo próprio; o driver
// traduz esse protocolo para DriverOutput. Nada fora do driver o conhece.

export type ProbeResult = {
  instalado: boolean;
  logado: boolean;
  modelos: string[];
};

export type TurnInput = {
  prompt: string;
  model: string;
  systemPrompt: string;
  /** Endereço do gateway MCP do núcleo (etapa 6). */
  mcpEndpoint: string | null;
  /** Sessão nativa do engine para continuar a conversa (etapa 3). */
  sessionRef: string | null;
  signal: AbortSignal;
};

/**
 * O que um driver emite. Não tem thread, turno nem bot: quem carimba o
 * contexto é o harness. Assim o driver não sabe em que conversa está.
 */
export type DriverOutput =
  | { type: 'text.delta'; data: { text: string } }
  | { type: 'text.done'; data: { text: string } }
  | { type: 'turn.usage'; data: { inputTokens: number; outputTokens: number } };

export interface Driver {
  readonly id: string;
  probe(): Promise<ProbeResult>;
  /**
   * Terminar a iteração = turno completo. Lançar = turno falhou.
   * Abortar `signal` deve fazer lançar um erro de nome `AbortError`.
   */
  runTurn(input: TurnInput): AsyncIterable<DriverOutput>;
}

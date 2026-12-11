// Driver contract: the only thing the core knows about an engine.
// Each engine (claude, codex, fake…) speaks its own protocol; the driver
// translates that protocol into DriverOutput. Nothing outside the driver knows it.

export type ProbeResult = {
  installed: boolean;
  loggedIn: boolean;
  models: string[];
};

/** Where the core's MCP gateway listens, and the token that identifies this turn to it. */
export type McpEndpoint = { url: string; token: string };

export type TurnInput = {
  prompt: string;
  model: string;
  systemPrompt: string;
  /**
   * The core's MCP gateway: the one MCP server an engine is given. Every tool
   * the bot may use is behind it. Null means the turn has no tools.
   */
  mcpEndpoint: McpEndpoint | null;
  /** The engine's native session, used to continue a conversation (stage 3). */
  sessionRef: string | null;
  signal: AbortSignal;
};

/**
 * What a driver emits. It carries no thread, turn or bot: the harness stamps
 * the context. That way the driver never knows which conversation it is in.
 */
export type DriverOutput =
  | { type: 'text.delta'; data: { text: string } }
  | { type: 'text.done'; data: { text: string } }
  | { type: 'turn.usage'; data: { inputTokens: number; outputTokens: number } }
  /** The engine's own id for this conversation. The harness hands it back as `sessionRef` next turn. */
  | { type: 'session.ref'; data: { sessionRef: string } };
// Tool calls are not here: they pass through the gateway, which records them.

export interface Driver {
  readonly id: string;
  probe(): Promise<ProbeResult>;
  /**
   * Finishing the iteration = turn completed. Throwing = turn failed.
   * Aborting `signal` must make it throw an error named `AbortError`.
   */
  runTurn(input: TurnInput): AsyncIterable<DriverOutput>;
  /**
   * Ends every engine process this driver started and resolves once they are
   * gone. The core calls it before exiting, so nothing is left running.
   */
  stop?(): Promise<void>;
}

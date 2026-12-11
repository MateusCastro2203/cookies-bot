// Driver for the `claude` CLI (Claude Code), using the subscription login.
//
// One child process per turn: `claude -p` prints one JSON object per line
// (stream-json) and this file translates those lines into DriverOutput.
// Nothing outside this file knows that protocol.
//
// The bot runs with no tools, no user settings and no MCP servers: it can only
// produce text. Tools arrive later through the core's own gateway.

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { Driver, DriverOutput, ProbeResult, TurnInput } from './driver.ts';

export type ClaudeDriverOptions = {
  /** Default `claude`. */
  command?: string;
  /** Arguments placed before the driver's own. Tests use it to run a fake CLI through node. */
  commandArgs?: string[];
  /** Working directory for the CLI: an empty, neutral folder. Created when missing. */
  cwd: string;
  /** Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** How long to wait after SIGTERM before SIGKILL. Default 2000. */
  killGraceMs?: number;
};

export class ClaudeCliNotFoundError extends Error {
  constructor() {
    super('claude CLI not found');
    this.name = 'ClaudeCliNotFoundError';
  }
}

/** The CLI has no conversation with the id we asked it to resume. */
class SessionNotFoundError extends Error {
  constructor() {
    super('claude no longer has this conversation');
    this.name = 'SessionNotFoundError';
  }
}

const MODELS = ['haiku', 'sonnet', 'opus'];
const PROBE_TIMEOUT_MS = 5_000;
const STDERR_TAIL_CHARS = 2_000;
const MAX_SESSION_REF_CHARS = 200;
const SESSION_NOT_FOUND = 'No conversation found with session ID';
/** With either of these set the CLI would bill an API key instead of the subscription. */
const API_CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

export type ClaudeTurnState = {
  /** Text streamed so far. */
  text: string;
  sessionRef: string | null;
  /** True once a successful result line was seen. */
  finished: boolean;
};

export type ClaudeLineResult =
  | { kind: 'outputs'; outputs: DriverOutput[] }
  | { kind: 'error'; message: string };

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

const NOTHING: ClaudeLineResult = { kind: 'outputs', outputs: [] };

/**
 * One parsed stdout line → what the driver emits for it. Updates `state`.
 * Lines the core has no use for (and anything malformed) produce nothing.
 */
export function translateClaudeLine(state: ClaudeTurnState, line: unknown): ClaudeLineResult {
  if (!isRecord(line)) return NOTHING;

  if (line.type === 'system' && line.subtype === 'init') {
    const id = line.session_id;
    if (state.sessionRef !== null || typeof id !== 'string' || id === '' || id.length > MAX_SESSION_REF_CHARS) {
      return NOTHING;
    }
    state.sessionRef = id;
    return { kind: 'outputs', outputs: [{ type: 'session.ref', data: { sessionRef: id } }] };
  }

  if (line.type === 'stream_event') {
    const event = line.event;
    if (!isRecord(event) || event.type !== 'content_block_delta' || !isRecord(event.delta)) return NOTHING;
    const { type, text } = event.delta;
    if (type !== 'text_delta' || typeof text !== 'string' || text === '') return NOTHING;
    state.text += text;
    return { kind: 'outputs', outputs: [{ type: 'text.delta', data: { text } }] };
  }

  if (line.type === 'result') {
    if (state.finished) return NOTHING;
    if (line.is_error === true) {
      const message = typeof line.result === 'string' && line.result !== '' ? line.result : 'claude reported an error';
      return { kind: 'error', message };
    }
    state.finished = true;
    const text = state.text !== '' ? state.text : typeof line.result === 'string' ? line.result : '';
    const usage = isRecord(line.usage) ? line.usage : {};
    return {
      kind: 'outputs',
      outputs: [
        { type: 'text.done', data: { text } },
        {
          type: 'turn.usage',
          data: {
            // Cached tokens are still input the model read.
            inputTokens:
              tokenCount(usage.input_tokens) +
              tokenCount(usage.cache_creation_input_tokens) +
              tokenCount(usage.cache_read_input_tokens),
            outputTokens: tokenCount(usage.output_tokens),
          },
        },
      ],
    };
  }

  return NOTHING;
}

/** Arguments for one turn. The prompt is not here: it goes through stdin. */
export function buildClaudeArgs(
  input: Pick<TurnInput, 'model' | 'systemPrompt' | 'sessionRef'>,
  newSessionId: string,
): string[] {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--model', input.model,
    // No built-in tools: the bot cannot read files or run commands.
    '--tools', '',
    // Ignore the user's hooks, CLAUDE.md and plugins: the bot is not their coding session.
    '--setting-sources', '',
    // With no --mcp-config this means "no MCP servers at all".
    '--strict-mcp-config',
  ];
  if (input.systemPrompt !== '') args.push('--system-prompt', input.systemPrompt);
  if (input.sessionRef !== null) args.push('--resume', input.sessionRef);
  else args.push('--session-id', newSessionId);
  return args;
}

function abortError(): Error {
  const error = new Error('turn cancelled');
  error.name = 'AbortError';
  return error;
}

type Item =
  | { kind: 'line'; text: string }
  | { kind: 'spawn-error'; error: NodeJS.ErrnoException }
  | { kind: 'close'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'abort' };

export class ClaudeDriver implements Driver {
  readonly id = 'claude';
  private readonly command: string;
  private readonly commandArgs: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly killGraceMs: number;

  constructor(options: ClaudeDriverOptions) {
    this.command = options.command ?? 'claude';
    this.commandArgs = options.commandArgs ?? [];
    this.cwd = options.cwd;
    this.killGraceMs = options.killGraceMs ?? 2_000;
    this.env = { ...(options.env ?? process.env) };
    for (const name of API_CREDENTIAL_VARS) delete this.env[name];
  }

  async probe(): Promise<ProbeResult> {
    const version = await this.runShort(['--version']);
    if (version === null) return { installed: false, loggedIn: false, models: [] };

    let loggedIn = false;
    const auth = await this.runShort(['auth', 'status']);
    if (auth !== null) {
      try {
        const parsed: unknown = JSON.parse(auth);
        loggedIn = isRecord(parsed) && parsed.loggedIn === true;
      } catch {
        // Not JSON: treat as not logged in.
      }
    }
    return { installed: true, loggedIn, models: [...MODELS] };
  }

  async *runTurn(input: TurnInput): AsyncGenerator<DriverOutput> {
    if (input.signal.aborted) throw abortError();

    let sessionRef = input.sessionRef;
    for (;;) {
      let producedText = false;
      try {
        for await (const output of this.runOnce(input, sessionRef)) {
          if (output.type === 'text.delta' || output.type === 'text.done') producedText = true;
          yield output;
        }
        return;
      } catch (error) {
        // The CLI lost this conversation (its files were cleaned up). Answering
        // in a fresh session beats failing the turn; tried once only.
        if (error instanceof SessionNotFoundError && sessionRef !== null && !producedText) {
          sessionRef = null;
          continue;
        }
        throw error;
      }
    }
  }

  private async *runOnce(input: TurnInput, sessionRef: string | null): AsyncGenerator<DriverOutput> {
    await mkdir(this.cwd, { recursive: true });
    if (input.signal.aborted) throw abortError();

    const args = [
      ...this.commandArgs,
      ...buildClaudeArgs({ model: input.model, systemPrompt: input.systemPrompt, sessionRef }, randomUUID()),
    ];
    const child = spawn(this.command, args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });

    // Everything the child does lands in this queue; the loop below drains it.
    const queue: Item[] = [];
    let wake: (() => void) | null = null;
    const push = (item: Item) => {
      queue.push(item);
      wake?.();
      wake = null;
    };

    let closed = false;
    let stderrTail = '';
    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const text of lines) push({ kind: 'line', text });
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (error: NodeJS.ErrnoException) => push({ kind: 'spawn-error', error }));
    child.on('close', (code, signal) => {
      closed = true;
      if (pending !== '') push({ kind: 'line', text: pending });
      push({ kind: 'close', code, signal });
    });

    // The prompt goes through stdin: no size limit, and a prompt that starts
    // with "-" can never be read as a flag.
    child.stdin.on('error', () => {
      // The child left before reading everything; its exit explains why.
    });
    child.stdin.end(input.prompt);

    const onAbort = () => push({ kind: 'abort' });
    input.signal.addEventListener('abort', onAbort, { once: true });

    const state: ClaudeTurnState = { text: '', sessionRef: null, finished: false };
    let failure: string | null = null;

    try {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        const item = queue.shift()!;

        if (item.kind === 'abort') throw abortError();

        if (item.kind === 'spawn-error') {
          if (item.error.code === 'ENOENT') throw new ClaudeCliNotFoundError();
          throw new Error(`could not start claude: ${item.error.message}`);
        }

        if (item.kind === 'line') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(item.text);
          } catch {
            continue;
          }
          const result = translateClaudeLine(state, parsed);
          // Keep reading after an error line: stderr, which says why, may still be arriving.
          if (result.kind === 'error') failure ??= result.message;
          else yield* result.outputs;
          continue;
        }

        // close
        if (state.finished) return;
        if (stderrTail.includes(SESSION_NOT_FOUND)) throw new SessionNotFoundError();
        if (failure !== null) throw new Error(failure);
        const how = item.code !== null ? `code ${item.code}` : `signal ${item.signal}`;
        throw new Error(`claude exited with ${how}: ${stderrTail.trim() || 'no error output'}`);
      }
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      // Reached on success, failure, cancel and when the consumer stops reading.
      // Whatever the reason, the child must not outlive the turn.
      if (!closed && child.pid !== undefined) {
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), this.killGraceMs);
        force.unref();
        child.once('close', () => clearTimeout(force));
      }
    }
  }

  /** Runs a quick CLI command. Returns stdout, or null if it failed, is missing or took too long. */
  private runShort(args: string[]): Promise<string | null> {
    return new Promise((resolve) => {
      const child = execFile(
        this.command,
        [...this.commandArgs, ...args],
        { cwd: process.cwd(), env: this.env, timeout: PROBE_TIMEOUT_MS },
        (error, stdout) => resolve(error ? null : stdout),
      );
      child.stdin?.end();
    });
  }
}

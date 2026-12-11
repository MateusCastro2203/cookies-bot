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
import { TOOL_ID_MAX_CHARS, TOOL_INPUT_MAX_CHARS, TOOL_PREVIEW_MAX_CHARS } from '../core/events.ts';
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
/** After the answer is complete, how long the CLI gets to exit by itself (it may still be saving the session). */
const EXIT_AFTER_RESULT_MS = 3_000;
const POLL_MS = 25;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** After an error line, how long to wait for the CLI to exit (and finish writing stderr) before failing anyway. */
const ERROR_EXIT_WAIT_MS = 1_500;
/** Only ids shaped like this are handed to --resume; anything else could be read as a flag. */
const SESSION_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
/**
 * Environment the CLI must not inherit:
 * - ANTHROPIC_* (API key, auth token, base URL) and CLAUDE_CODE_USE_* (Bedrock,
 *   Vertex, Foundry) would make it bill something other than the subscription;
 * - COOKIES_* holds the core's own secrets, such as the API token.
 */
const BLOCKED_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_USE_', 'COOKIES_'];
/**
 * Turning the built-in tools off is not enough: the CLI itself attaches any
 * file written as "@/path" in a prompt. Denying Read stops that too (measured
 * on 2.1.341), so the bot really cannot see files.
 */
/** A server name ends up inside a flag value (`mcp__<name>`), so its shape is checked here too. */
const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SETTINGS = JSON.stringify({ permissions: { deny: ['Read'] } });

export type ClaudeTurnState = {
  /** Text streamed so far. */
  text: string;
  sessionRef: string | null;
  /** True once a successful result line was seen. */
  finished: boolean;
  /** Tool calls seen this turn, so each is reported once and results match a request. */
  tools: Map<string, 'requested' | 'done'>;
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

/** `mcp__notes__read_note` → `notes · read_note`. */
function displayToolName(name: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return (match ? `${match[1]} · ${match[2]}` : name).slice(0, TOOL_ID_MAX_CHARS);
}

/** A tool result's content is either a string or a list of blocks; only text is kept. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is Json => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

function contentBlocks(line: Json): Json[] {
  const content = isRecord(line.message) ? line.message.content : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** The model asked for tools: the complete input is on the `assistant` line. */
function toolRequests(state: ClaudeTurnState, line: Json): DriverOutput[] {
  const outputs: DriverOutput[] = [];
  for (const block of contentBlocks(line)) {
    const { id, name } = block;
    if (block.type !== 'tool_use' || typeof id !== 'string' || id === '' || id.length > TOOL_ID_MAX_CHARS) continue;
    if (typeof name !== 'string' || name === '' || state.tools.has(id)) continue;
    state.tools.set(id, 'requested');
    const input = (JSON.stringify(block.input ?? {}) ?? '{}').slice(0, TOOL_INPUT_MAX_CHARS);
    outputs.push({ type: 'tool.requested', data: { toolId: id, name: displayToolName(name), input } });
  }
  return outputs;
}

/** The engine ran the tools: results come back on a `user` line. */
function toolResults(state: ClaudeTurnState, line: Json): DriverOutput[] {
  const outputs: DriverOutput[] = [];
  for (const block of contentBlocks(line)) {
    const id = block.tool_use_id;
    if (block.type !== 'tool_result' || typeof id !== 'string' || state.tools.get(id) !== 'requested') continue;
    state.tools.set(id, 'done');
    outputs.push({
      type: 'tool.result',
      data: { toolId: id, ok: block.is_error !== true, preview: resultText(block.content).slice(0, TOOL_PREVIEW_MAX_CHARS) },
    });
  }
  return outputs;
}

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
    if (!isRecord(event)) return NOTHING;
    if (event.type === 'content_block_start') {
      // A turn with tools has several text blocks. Without a separator the
      // text before a tool call would run straight into the text after it.
      const startsText = isRecord(event.content_block) && event.content_block.type === 'text';
      if (!startsText || state.text === '') return NOTHING;
      state.text += '\n\n';
      return { kind: 'outputs', outputs: [{ type: 'text.delta', data: { text: '\n\n' } }] };
    }
    if (event.type !== 'content_block_delta' || !isRecord(event.delta)) return NOTHING;
    const { type, text } = event.delta;
    if (type !== 'text_delta' || typeof text !== 'string' || text === '') return NOTHING;
    state.text += text;
    return { kind: 'outputs', outputs: [{ type: 'text.delta', data: { text } }] };
  }

  if (line.type === 'assistant') return { kind: 'outputs', outputs: toolRequests(state, line) };
  if (line.type === 'user') return { kind: 'outputs', outputs: toolResults(state, line) };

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
  input: Pick<TurnInput, 'model' | 'systemPrompt' | 'sessionRef' | 'mcpServers'>,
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
    '--settings', SETTINGS,
  ];
  if (input.mcpServers.length > 0) {
    const servers: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
    for (const server of input.mcpServers) {
      if (!MCP_SERVER_NAME_RE.test(server.name)) throw new Error(`invalid MCP server name: ${JSON.stringify(server.name)}`);
      servers[server.name] = { command: server.command, args: server.args, env: server.env };
    }
    // Passthrough: the CLI starts these servers and talks MCP to them itself.
    args.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
    // MCP tools are denied unless allowed; allow exactly the servers this bot was given.
    args.push('--allowedTools', Object.keys(servers).map((name) => `mcp__${name}`).join(','));
  }
  if (input.systemPrompt !== '') args.push('--system-prompt', input.systemPrompt);
  if (input.sessionRef !== null && SESSION_REF_RE.test(input.sessionRef)) args.push('--resume', input.sessionRef);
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
  /** Process groups of the CLIs currently running. */
  private readonly running = new Set<number>();
  /** Shutdowns in progress; stop() waits for them. */
  private readonly ending = new Set<Promise<void>>();

  constructor(options: ClaudeDriverOptions) {
    this.command = options.command ?? 'claude';
    this.commandArgs = options.commandArgs ?? [];
    this.cwd = options.cwd;
    this.killGraceMs = options.killGraceMs ?? 2_000;
    this.env = Object.fromEntries(
      Object.entries(options.env ?? process.env).filter(
        ([name]) => !BLOCKED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)),
      ),
    );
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

  async stop(): Promise<void> {
    for (const pid of this.running) this.endGroup(pid, 0);
    await Promise.all(this.ending);
  }

  /**
   * Ends a CLI and anything it started. The CLI runs as the leader of its own
   * process group, so signalling the group also reaches the real process
   * behind a wrapper script. SIGTERM first; SIGKILL if it is still there after
   * the grace period.
   */
  private endGroup(pid: number, waitFirstMs: number): void {
    if (!this.running.delete(pid)) return;
    const alive = () => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-pid, name);
      } catch {
        // Already gone.
      }
    };
    const waitGone = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (alive() && Date.now() < deadline) await sleep(POLL_MS);
      return !alive();
    };
    const ended = (async () => {
      if (await waitGone(waitFirstMs)) return;
      signal('SIGTERM');
      if (await waitGone(this.killGraceMs)) return;
      signal('SIGKILL');
      await waitGone(1_000);
    })();
    this.ending.add(ended);
    void ended.finally(() => this.ending.delete(ended));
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
      ...buildClaudeArgs(
        { model: input.model, systemPrompt: input.systemPrompt, sessionRef, mcpServers: input.mcpServers },
        randomUUID(),
      ),
    ];
    const child = spawn(this.command, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so the whole group can be stopped at once.
      detached: true,
    });
    const pid = child.pid;
    if (pid !== undefined) this.running.add(pid);

    // Everything the child does lands in this queue; the loop below drains it.
    const queue: Item[] = [];
    let wake: (() => void) | null = null;
    const push = (item: Item) => {
      queue.push(item);
      wake?.();
      wake = null;
    };

    let exited = false;
    child.on('exit', () => {
      exited = true;
    });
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

    const state: ClaudeTurnState = { text: '', sessionRef: null, finished: false, tools: new Map() };
    let failure: string | null = null;
    let giveUp: ReturnType<typeof setTimeout> | null = null;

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
          if (result.kind === 'error') {
            failure ??= result.message;
            // ...but not forever: a CLI that reports an error and never exits must not hang the turn.
            giveUp ??= setTimeout(() => push({ kind: 'close', code: null, signal: null }), ERROR_EXIT_WAIT_MS);
            continue;
          }
          yield* result.outputs;
          // The result line is the end of the turn. Waiting for the process to
          // exit as well would leave the message "streaming" if the CLI lingers.
          if (state.finished) return;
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
      if (giveUp !== null) clearTimeout(giveUp);
      // Reached on success, failure, cancel and when the consumer stops reading.
      // Whatever the reason, the child must not outlive the turn.
      if (pid !== undefined) {
        // A turn that ended well lets the CLI leave by itself first. Anything
        // else (cancel, failure, consumer gone) stops it right away.
        this.endGroup(pid, state.finished && !exited ? EXIT_AFTER_RESULT_MS : 0);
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

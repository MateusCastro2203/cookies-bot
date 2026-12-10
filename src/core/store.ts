// Store: one append-only NDJSON file per thread.
// The file is the source of truth; a conversation's state is always rebuilt
// by re-reading and folding these events (see fold.ts).

import { appendFile, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEvent, THREAD_ID_RE, type CanonicalEvent } from './events.ts';

const EXT = '.ndjson';

export class InvalidThreadIdError extends Error {
  constructor(threadId: unknown) {
    super(`invalid thread id: ${JSON.stringify(threadId)}`);
    this.name = 'InvalidThreadIdError';
  }
}

/** Cookies-Bot data folder: `COOKIES_HOME` or `~/.cookies-bot`. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.COOKIES_HOME?.trim();
  return configured ? configured : join(homedir(), '.cookies-bot');
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export class ThreadStore {
  private readonly dir: string;
  /** Tail of each thread's write queue; keeps appends from interleaving. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Threads whose end-of-file was already checked in this run. */
  private readonly checked = new Set<string>();

  constructor(home: string) {
    this.dir = join(home, 'threads');
  }

  /** The id is validated before it becomes a path: this is what stops writes outside `home`. */
  private pathFor(threadId: string): string {
    if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) {
      throw new InvalidThreadIdError(threadId);
    }
    return join(this.dir, threadId + EXT);
  }

  async append(e: CanonicalEvent): Promise<void> {
    const file = this.pathFor(e.threadId);
    const line = JSON.stringify(e) + '\n';

    const previous = this.queues.get(e.threadId) ?? Promise.resolve();
    const write = previous.then(() => this.writeLine(e.threadId, file, line));
    // The queue keeps going even if this write fails; the caller gets the error through `write`.
    const tail = write.catch(() => {});
    this.queues.set(e.threadId, tail);
    void tail.then(() => {
      if (this.queues.get(e.threadId) === tail) this.queues.delete(e.threadId);
    });
    return write;
  }

  private async writeLine(threadId: string, file: string, line: string): Promise<void> {
    let prefix = '';
    if (!this.checked.has(threadId)) {
      await mkdir(this.dir, { recursive: true });
      // If the previous run died mid-line, start on a fresh line so the next
      // event does not get glued to the truncated fragment.
      if (await endsWithoutNewline(file)) prefix = '\n';
      this.checked.add(threadId);
    }
    await appendFile(file, prefix + line, 'utf8');
  }

  async read(threadId: string): Promise<CanonicalEvent[]> {
    const file = this.pathFor(threadId);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }

    const events: CanonicalEvent[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        events.push(parseEvent(JSON.parse(line)));
      } catch {
        // Truncated line or unknown format: it stays in the file, it does not enter the state.
      }
    }
    return events;
  }

  async listThreads(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(EXT))
      .map((name) => name.slice(0, -EXT.length))
      .filter((id) => THREAD_ID_RE.test(id))
      .sort();
  }
}

async function endsWithoutNewline(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const lastByte = Buffer.alloc(1);
    await handle.read(lastByte, 0, 1, size - 1);
    return lastByte[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}

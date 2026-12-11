// Bot registry: the bots the app knows, kept in one JSON file.
//
// A bot is configuration, not a process. The registry is where that
// configuration lives; the harness asks it for a bot each time a turn starts,
// so an edit applies from the next message on.

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

export type BotConfig = {
  /** Generated from the name when the bot is created; never changes. */
  id: string;
  name: string;
  instructions: string;
  /** `engine/model`, e.g. `claude/haiku`. */
  model: string;
  /** Names from the MCP server catalog. */
  mcpServers: string[];
  /** Tools of the core itself this bot may use, such as handing a task to another bot. */
  internalTools: InternalTool[];
};

export const INTERNAL_TOOLS = ['delegate', 'read_thread'] as const;
export type InternalTool = (typeof INTERNAL_TOOLS)[number];

export type BotInput = Omit<BotConfig, 'id' | 'internalTools'> & { internalTools?: InternalTool[] };

/** Anything the harness can ask for bots. */
export type BotSource = {
  list(): BotConfig[];
  get(id: string): BotConfig | null;
};

export class UnknownBotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownBotError';
  }
}

export class InvalidBotError extends Error {
  readonly field: 'name' | 'instructions' | 'model' | 'mcpServers' | 'internalTools';

  constructor(field: InvalidBotError['field'], message: string) {
    super(message);
    this.name = 'InvalidBotError';
    this.field = field;
  }
}

export class BotLimitError extends Error {
  constructor() {
    super(`there can be at most ${MAX_BOTS} bots`);
    this.name = 'BotLimitError';
  }
}

export const MAX_BOTS = 50;
export const MAX_NAME_CHARS = 40;
export const MAX_INSTRUCTIONS_CHARS = 20_000;
const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Ids of deleted bots that are remembered so they are not handed out again. */
const MAX_RETIRED_IDS = 1_000;

/** Shape only. Whether the engine or the servers still exist is not checked when reading. */
const fileSchema = z.strictObject({
  version: z.literal(1),
  bots: z
    .array(
      z.strictObject({
        id: z.string().regex(BOT_ID_RE),
        name: z.string().min(1).max(MAX_NAME_CHARS),
        instructions: z.string().max(MAX_INSTRUCTIONS_CHARS),
        model: z.string().min(1).max(200),
        mcpServers: z.array(z.string().min(1).max(40)).max(50),
        internalTools: z.array(z.enum(INTERNAL_TOOLS)).max(INTERNAL_TOOLS.length).default([]),
      }),
    )
    .max(MAX_BOTS)
    .refine((bots) => new Set(bots.map((bot) => bot.id)).size === bots.length, 'duplicate bot id'),
  retiredIds: z.array(z.string().regex(BOT_ID_RE)).max(MAX_RETIRED_IDS).default([]),
});

const copy = (bot: BotConfig): BotConfig => ({
  ...bot,
  mcpServers: [...bot.mcpServers],
  internalTools: [...bot.internalTools],
});

/** "Café com Leite!" → "cafe-com-leite". */
function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug === '' ? 'bot' : slug;
}

type OpenOptions = {
  file: string;
  /** Written to the file the first time the app runs. */
  defaults: BotConfig[];
  /** Engines available right now and the models each offers. */
  engines: () => Record<string, string[]>;
  /** Names in the MCP server catalog. */
  mcpServers: string[];
};

export class BotRegistry implements BotSource {
  private bots: BotConfig[];
  /**
   * Ids of deleted bots. A deleted bot's conversation stays on disk under its
   * id; a new bot with the same id would open showing that conversation.
   */
  private retiredIds: string[];
  private readonly file: string;
  private readonly engines: () => Record<string, string[]>;
  private readonly mcpServers: ReadonlySet<string>;
  /** Changes run one at a time, each one validated against the result of the previous. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(bots: BotConfig[], retiredIds: string[], options: OpenOptions) {
    this.bots = bots;
    this.retiredIds = retiredIds;
    this.file = options.file;
    this.engines = options.engines;
    this.mcpServers = new Set(options.mcpServers);
  }

  static async open(options: OpenOptions): Promise<BotRegistry> {
    let raw: string | null = null;
    try {
      raw = await readFile(options.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (raw !== null) {
      try {
        const parsed = fileSchema.parse(JSON.parse(raw));
        return new BotRegistry(parsed.bots, parsed.retiredIds, options);
      } catch (error) {
        // Never overwrite in silence something a person may have edited by hand.
        const aside = `${options.file}.broken`;
        await rename(options.file, aside);
        console.error(`cookies-bot: ${options.file} could not be read and was moved to ${aside}:`, (error as Error).message);
      }
    }

    const registry = new BotRegistry(options.defaults.map(copy), [], options);
    await mkdir(dirname(options.file), { recursive: true });
    await registry.save(registry.bots, registry.retiredIds);
    return registry;
  }

  list(): BotConfig[] {
    return this.bots.map(copy);
  }

  get(id: string): BotConfig | null {
    const bot = this.bots.find((b) => b.id === id);
    return bot ? copy(bot) : null;
  }

  create(input: BotInput): Promise<BotConfig> {
    return this.change(() => {
      if (this.bots.length >= MAX_BOTS) throw new BotLimitError();
      const bot: BotConfig = { id: this.freeId(input.name), ...this.validate(input, null) };
      return { bots: [...this.bots, bot], result: bot };
    });
  }

  /** `check` runs right before the change is computed; if it throws, nothing changes. */
  update(id: string, input: BotInput, check?: () => void): Promise<BotConfig> {
    return this.change(() => {
      if (!this.bots.some((b) => b.id === id)) throw new UnknownBotError(`unknown bot: ${id}`);
      check?.();
      const bot: BotConfig = { id, ...this.validate(input, id) };
      return { bots: this.bots.map((b) => (b.id === id ? bot : b)), result: bot };
    });
  }

  remove(id: string, check?: () => void): Promise<void> {
    return this.change(() => {
      if (!this.bots.some((b) => b.id === id)) throw new UnknownBotError(`unknown bot: ${id}`);
      check?.();
      return {
        bots: this.bots.filter((b) => b.id !== id),
        retiredIds: [...this.retiredIds, id].slice(-MAX_RETIRED_IDS),
        result: undefined,
      };
    });
  }

  /** Strict: used when creating and editing, never when reading the file. */
  private validate(input: BotInput, ownId: string | null): Omit<BotConfig, 'id'> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name === '' || name.length > MAX_NAME_CHARS) {
      throw new InvalidBotError('name', `the name must have between 1 and ${MAX_NAME_CHARS} characters`);
    }
    if (this.bots.some((b) => b.id !== ownId && b.name.toLowerCase() === name.toLowerCase())) {
      throw new InvalidBotError('name', 'another bot already has this name');
    }

    if (typeof input.instructions !== 'string' || input.instructions.length > MAX_INSTRUCTIONS_CHARS) {
      throw new InvalidBotError('instructions', `the instructions can have at most ${MAX_INSTRUCTIONS_CHARS} characters`);
    }

    const separator = typeof input.model === 'string' ? input.model.indexOf('/') : -1;
    const engines = this.engines();
    const engine = separator > 0 ? input.model.slice(0, separator) : '';
    const models = Object.hasOwn(engines, engine) ? engines[engine] : undefined;
    if (!models || !models.includes(input.model.slice(separator + 1))) {
      throw new InvalidBotError('model', `unknown engine or model: ${String(input.model)}`);
    }

    const servers = Array.isArray(input.mcpServers) ? input.mcpServers : null;
    if (
      servers === null ||
      new Set(servers).size !== servers.length ||
      servers.some((server) => !this.mcpServers.has(server))
    ) {
      throw new InvalidBotError('mcpServers', 'unknown or repeated MCP server');
    }

    const internal = input.internalTools ?? [];
    if (
      !Array.isArray(internal) ||
      new Set(internal).size !== internal.length ||
      internal.some((tool) => !(INTERNAL_TOOLS as readonly unknown[]).includes(tool))
    ) {
      throw new InvalidBotError('internalTools', 'unknown or repeated internal tool');
    }

    return { name, instructions: input.instructions, model: input.model, mcpServers: [...servers], internalTools: [...internal] };
  }

  private freeId(name: string): string {
    const base = slugify(typeof name === 'string' ? name : '');
    const taken = new Set([...this.bots.map((b) => b.id), ...this.retiredIds]);
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1) {
      const suffix = `-${n}`;
      const candidate = base.slice(0, 40 - suffix.length) + suffix;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Runs one change after the previous finished. Memory changes only once the file is written. */
  private change<T>(compute: () => { bots: BotConfig[]; retiredIds?: string[]; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const { bots, retiredIds = this.retiredIds, result } = compute();
      await this.save(bots, retiredIds);
      this.bots = bots;
      this.retiredIds = retiredIds;
      return (result === undefined ? result : copy(result as BotConfig)) as T;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Write to a temporary file, then rename over the real one: a crash never leaves half a file. */
  private async save(bots: BotConfig[], retiredIds: string[]): Promise<void> {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 1, bots, retiredIds }, null, 2)}\n`);
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}

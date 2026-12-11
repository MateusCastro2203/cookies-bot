// Entry point of the core process.
// The desktop shell starts this as a child process, reads the port from the
// COOKIES_LISTENING line and talks to it over HTTP and SSE like any client.

import type { Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { EventBus } from '../core/bus.ts';
import { resolveHome, ThreadStore } from '../core/store.ts';
import { ClaudeDriver } from '../drivers/claude.ts';
import type { Driver } from '../drivers/driver.ts';
import { FakeDriver, loadFakeScript } from '../drivers/fake.ts';
import { Connectors } from '../gateway/connectors.ts';
import { Gateway } from '../gateway/gateway.ts';
import { internalTools } from '../gateway/internal-tools.ts';
import { TurnTokens } from '../gateway/tokens.ts';
import { Harness } from '../harness/harness.ts';
import { loadMcpCatalog } from '../registry/mcp-catalog.ts';
import { BotRegistry, type BotConfig } from '../registry/registry.ts';
import { createApp } from './server.ts';

const SHUTDOWN_GRACE_MS = 5_000;
const REPO_ROOT = join(import.meta.dirname, '../..');

function fail(message: string): never {
  console.error(`cookies-bot core: ${message}`);
  process.exit(1);
}

function readPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    fail(`COOKIES_PORT must be an integer between 0 and 65535, got ${JSON.stringify(raw)}`);
  }
  return port;
}

const token = process.env.COOKIES_TOKEN;
if (!token) fail('COOKIES_TOKEN is required; the desktop shell generates one per launch');

const port = readPort(process.env.COOKIES_PORT);
const allowedOrigins = (process.env.COOKIES_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const scriptPath =
  process.env.COOKIES_FAKE_SCRIPT ?? join(REPO_ROOT, 'config/fake-script.json');

const bus = new EventBus();
const home = resolveHome();
const store = new ThreadStore(home);
const drivers: Record<string, Driver> = {
  fake: new FakeDriver(await loadFakeScript(scriptPath)),
  // Its own empty folder: the CLI must not pick up files from wherever the app was started.
  claude: new ClaudeDriver({
    command: process.env.COOKIES_CLAUDE_BIN || 'claude',
    cwd: join(home, 'engines', 'claude'),
  }),
};
/** Engines the app has a driver for, and the models each one offers. */
const ENGINE_MODELS: Record<string, string[]> = {
  claude: ['haiku', 'sonnet', 'opus'],
  fake: ['fast', 'careful'],
};

// MCP servers come from a file in the repository, never from the window or the API.
const mcpCatalog = await loadMcpCatalog(join(REPO_ROOT, 'config/mcp-servers.json'), REPO_ROOT);
const registry = await BotRegistry.open({
  file: join(home, 'bots.json'),
  defaults: JSON.parse(await readFile(join(REPO_ROOT, 'config/default-bots.json'), 'utf8')) as BotConfig[],
  engines: () => ENGINE_MODELS,
  mcpServers: Object.keys(mcpCatalog),
});

// The gateway: the one MCP server every engine is given. The harness hands each
// turn a token; the gateway uses it to know which bot is calling.
const tokens = new TurnTokens();
const connectors = new Connectors(mcpCatalog);
/** Known only once the server is listening; until then a turn would get no tools. */
let gatewayUrl: string | null = null;
const harness = new Harness({
  bus,
  store,
  drivers,
  bots: registry,
  tokens,
  gatewayUrl: () => gatewayUrl,
  prepareTools: (grant) => gateway.warm(grant),
});
const gateway: Gateway = new Gateway({
  bots: registry,
  connectors,
  internal: internalTools({ harness, bots: registry }),
  catalog: Object.keys(mcpCatalog),
  emit: (event) => harness.emit(event),
});
await harness.recoverInterrupted();

const app = createApp({ harness, bus, registry, drivers, mcpCatalog, token, allowedOrigins, gateway: { gateway, tokens } });

// Loopback only: the core must never be reachable from another machine.
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, (info) => {
  gatewayUrl = `http://127.0.0.1:${info.port}/mcp`;
  console.log(`COOKIES_LISTENING ${JSON.stringify({ port: info.port })}`);
}) as Server;

server.on('error', (error) => fail(`could not listen: ${error.message}`));

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  const force = setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS);
  force.unref();

  server.close();
  harness.cancelAll();
  // Wait for the cancelled turns to write their turn.failed before leaving.
  await harness.idle();
  // Engine processes run in their own groups: they are stopped here, or they would outlive us.
  await Promise.all(Object.values(drivers).map((driver) => driver.stop?.()));
  // So are the MCP servers the core started.
  await connectors.stop();
  // Open SSE streams would keep the process alive forever.
  server.closeAllConnections();
  process.exit(0);
}

// The shell keeps a pipe open to our stdin and never writes to it. If the
// shell dies in any way, even killed outright, the pipe closes and we leave
// too. Without this a crashed shell would leave the core running forever.
if (process.env.COOKIES_EXIT_WITH_PARENT === '1') {
  process.stdin.on('end', () => void shutdown());
  process.stdin.on('error', () => void shutdown());
  process.stdin.resume();
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

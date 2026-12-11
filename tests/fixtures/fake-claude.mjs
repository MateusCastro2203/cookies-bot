#!/usr/bin/env node
// Stand-in for the `claude` CLI, used by tests. It prints recorded stream-json
// lines so the driver can be exercised without spending any quota.
// Behaviour is picked with FAKE_CLAUDE_MODE.

import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fixture = (name) => readFileSync(join(here, 'claude', `${name}.ndjson`), 'utf8');
const argAfter = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const line = (value) => `${JSON.stringify(value)}\n`;

if (args[0] === '--version') {
  console.log('0.0.0 (fake claude)');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: process.env.FAKE_CLAUDE_LOGGED_OUT !== '1' }));
  process.exit(0);
}

/** What --mcp-config points to, when it is a file: tests check its content and permissions. */
function readMcpConfig() {
  const path = argAfter('--mcp-config');
  if (path === null) return null;
  try {
    return { path, mode: statSync(path).mode, content: JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return { path, mode: 0, content: null };
  }
}

/** One JSON-RPC request to the gateway named in the config file, like the real CLI makes. */
async function gatewayRequest(method, params) {
  const { url, headers } = readMcpConfig().content.mcpServers.cookies;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.text();
  if (!res.ok) return { httpStatus: res.status };
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(body);
  const data = body.split('\n').filter((l) => l.startsWith('data: ')).at(-1);
  return JSON.parse(data.slice('data: '.length));
}

let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;

if (process.env.FAKE_CLAUDE_ARGSFILE) {
  writeFileSync(
    process.env.FAKE_CLAUDE_ARGSFILE,
    JSON.stringify({ args, mcpConfig: readMcpConfig(), noProxy: [process.env.NO_PROXY, process.env.no_proxy], cwd: process.cwd(), envNames: Object.keys(process.env), hasApiKey: 'ANTHROPIC_API_KEY' in process.env, hasAuthToken: 'ANTHROPIC_AUTH_TOKEN' in process.env }),
  );
}

// One line per run, so a test can count how many times the CLI was started.
if (process.env.FAKE_CLAUDE_COUNTFILE) appendFileSync(process.env.FAKE_CLAUDE_COUNTFILE, 'run\n');

const sessionId = argAfter('--resume') ?? argAfter('--session-id') ?? 'sess-fixture-0001';

async function printOk() {
  const text = fixture('ok').replaceAll('sess-fixture-0001', sessionId);
  // Cut in the middle of a line: the driver must reassemble it.
  const cut = text.indexOf('text_delta') + 4;
  process.stdout.write(text.slice(0, cut));
  await sleep(20);
  process.stdout.write(text.slice(cut));
}

switch (mode) {
  case 'ok':
    await printOk();
    break;

  case 'unknown-session':
    if (args.includes('--resume')) {
      process.stdout.write(fixture('unknown-session'));
      process.stderr.write(`No conversation found with session ID: ${argAfter('--resume')}\n`);
      process.exitCode = 1;
    } else {
      await printOk();
    }
    break;

  case 'unknown-session-always':
    process.stdout.write(fixture('unknown-session'));
    process.stderr.write('No conversation found with session ID: whatever\n');
    process.exitCode = 1;
    break;

  case 'text-then-unknown-session':
    process.stdout.write(
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } }),
    );
    process.stdout.write(fixture('unknown-session'));
    process.stderr.write('No conversation found with session ID: whatever\n');
    process.exitCode = 1;
    break;

  case 'stubborn':
    // Ignores the polite request to stop: only SIGKILL ends it.
    process.on('SIGTERM', () => {});
    if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(process.pid));
    process.stdout.write(line({ type: 'system', subtype: 'init', session_id: sessionId }));
    process.stdout.write(
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'starting' } } }),
    );
    await sleep(60_000);
    break;

  case 'bad-model':
    process.stdout.write(fixture('bad-model'));
    process.exitCode = 1;
    break;

  case 'linger':
    // Prints a complete answer but does not exit: the turn must still end.
    await printOk();
    await sleep(5_000);
    break;

  case 'linger-error':
    process.stdout.write(fixture('bad-model'));
    await sleep(5_000);
    break;

  case 'tools':
    process.stdout.write(fixture('tools').replaceAll('sess-fixture-0001', sessionId));
    break;

  case 'gateway': {
    // Behaves like a model that uses the gateway: lists the tools, calls the
    // ones named in FAKE_CLAUDE_CALLS (or in the prompt, as JSON after "call "),
    // and answers with everything it got back.
    if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(process.pid));
    process.stdout.write(line({ type: 'system', subtype: 'init', session_id: sessionId }));
    const listed = await gatewayRequest('tools/list', {});
    const names = (listed.result?.tools ?? []).map((tool) => tool.name);
    const calls = stdin.startsWith('call ') ? JSON.parse(stdin.slice(5)) : JSON.parse(process.env.FAKE_CLAUDE_CALLS ?? '[]');
    const results = [];
    for (const call of calls) {
      const answer = await gatewayRequest('tools/call', { name: call.name, arguments: call.arguments ?? {} });
      const content = answer.result?.content?.[0]?.text ?? JSON.stringify(answer);
      results.push(`${call.name}${answer.result?.isError ? ' (error)' : ''}: ${content}`);
    }
    const text = [`tools: ${names.join(',')}`, ...results].join('\n');
    process.stdout.write(line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }));
    process.stdout.write(line({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } }));
    break;
  }

  case 'crash':
    process.stderr.write('boom\n');
    process.exitCode = 3;
    break;

  case 'echo-stdin':
    process.stdout.write(line({ type: 'system', subtype: 'init', session_id: sessionId }));
    process.stdout.write('this line is not JSON\n');
    process.stdout.write(
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: stdin } } }),
    );
    process.stdout.write(
      line({ type: 'result', subtype: 'success', is_error: false, result: stdin, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } }),
    );
    break;

  case 'slow':
    if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(process.pid));
    process.stdout.write(line({ type: 'system', subtype: 'init', session_id: sessionId }));
    process.stdout.write(
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'starting' } } }),
    );
    await sleep(60_000);
    break;

  default:
    process.stderr.write(`fake-claude: unknown mode ${mode}\n`);
    process.exitCode = 2;
}

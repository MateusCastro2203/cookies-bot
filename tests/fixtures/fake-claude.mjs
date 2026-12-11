#!/usr/bin/env node
// Stand-in for the `claude` CLI, used by tests. It prints recorded stream-json
// lines so the driver can be exercised without spending any quota.
// Behaviour is picked with FAKE_CLAUDE_MODE.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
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

let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;

if (process.env.FAKE_CLAUDE_ARGSFILE) {
  writeFileSync(
    process.env.FAKE_CLAUDE_ARGSFILE,
    JSON.stringify({ args, cwd: process.cwd(), envNames: Object.keys(process.env), hasApiKey: 'ANTHROPIC_API_KEY' in process.env, hasAuthToken: 'ANTHROPIC_AUTH_TOKEN' in process.env }),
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

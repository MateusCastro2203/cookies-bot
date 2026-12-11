#!/usr/bin/env node
// A tiny MCP server, written by hand to show the protocol with nothing hidden.
//
// MCP over stdio is JSON-RPC 2.0, one message per line:
//   client → server  {"jsonrpc":"2.0","id":1,"method":"tools/list"}
//   server → client  {"jsonrpc":"2.0","id":1,"result":{...}}
// A message without an id is a notification and gets no reply.
//
// This server offers two read-only tools over one folder of notes (NOTES_DIR).
// Nothing outside that folder can be read, whatever name the model asks for.

import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';

const NOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.md$/;
const MAX_NOTE_CHARS = 20_000;

const TOOLS = [
  {
    name: 'list_notes',
    description: 'List the file names of all notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_note',
    description: 'Read one note by its file name, as returned by list_notes.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
];

if (!process.env.NOTES_DIR) {
  console.error('notes: NOTES_DIR is required');
  process.exit(1);
}
const root = await realpath(process.env.NOTES_DIR).catch(() => null);
if (root === null) {
  console.error(`notes: NOTES_DIR does not exist: ${process.env.NOTES_DIR}`);
  process.exit(1);
}

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const notFound = () => ({ ...text('note not found'), isError: true });

/** The real path of a note, or null if the name is not a note inside the folder. */
async function resolveNote(name) {
  if (typeof name !== 'string' || !NOTE_NAME_RE.test(name)) return null;
  try {
    // realpath follows links: a link pointing out of the folder lands outside `root` and is refused.
    const real = await realpath(join(root, name));
    return real.startsWith(root + sep) ? real : null;
  } catch {
    return null;
  }
}

async function callTool(name, args) {
  if (name === 'list_notes') {
    const names = [];
    for (const entry of (await readdir(root)).sort()) {
      if ((await resolveNote(entry)) !== null) names.push(entry);
    }
    return text(names.join('\n'));
  }
  if (name === 'read_note') {
    const path = await resolveNote(args?.name);
    if (path === null) return notFound();
    try {
      return text((await readFile(path, 'utf8')).slice(0, MAX_NOTE_CHARS));
    } catch {
      return notFound();
    }
  }
  return { ...text(`unknown tool: ${name}`), isError: true };
}

async function handle(message) {
  switch (message.method) {
    case 'initialize':
      return {
        // Answer with the version the client asked for: this server uses nothing version-specific.
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'notes', version: '1.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      return callTool(message.params?.name, message.params?.arguments);
    default:
      throw Object.assign(new Error(`method not found: ${message.method}`), { code: -32601 });
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const lines = createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== 'object' || typeof message.method !== 'string') return;
  const isRequest = message.id !== undefined && message.id !== null;
  try {
    const result = await handle(message);
    if (isRequest) send({ jsonrpc: '2.0', id: message.id, result });
  } catch (error) {
    if (isRequest) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: error.message } });
    }
  }
});
// The client closing our input is how it tells us to leave.
lines.on('close', () => process.exit(0));

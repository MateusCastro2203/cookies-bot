// Smallest MCP server over stdio, for tests: one JSON message per line.
import { createInterface } from 'node:readline';

export function serve(tools, options = {}) {
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: process.stdin }).on('line', async (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') {
      if (options.silent) return;
      return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '0' } });
    }
    if (message.method === 'ping') return reply({});
    if (message.method === 'tools/list') {
      return reply({
        tools: Object.keys(tools).map((name) => ({ name, description: `does ${name}`, inputSchema: { type: 'object', properties: {} } })),
      });
    }
    if (message.method === 'tools/call') {
      const tool = tools[message.params.name];
      if (!tool) return reply({ content: [{ type: 'text', text: 'no such tool' }], isError: true });
      return reply(await tool(message.params.arguments ?? {}));
    }
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
  });
  if (!options.keepAlive) process.stdin.on('close', () => process.exit(0));
}

export const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });

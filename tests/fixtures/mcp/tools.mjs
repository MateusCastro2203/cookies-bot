// A well-behaved server with a few tools that show what a connector passes through.
import { serve, text } from './base.mjs';

serve({
  echo: async (args) => text(JSON.stringify(args)),
  pid: async () => text(String(process.pid)),
  env: async () => text(JSON.stringify(process.env)),
  fail: async () => text('it broke', true),
  parts: async () => ({ content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'two' }] }),
  die: async () => process.exit(3),
  hang: async () => new Promise(() => {}),
});

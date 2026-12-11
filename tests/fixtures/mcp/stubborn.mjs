// Works, but ignores both the end of stdin and SIGTERM: only SIGKILL stops it.
import { serve, text } from './base.mjs';

process.on('SIGTERM', () => {});
setInterval(() => {}, 1_000);
serve({ pid: async () => text(String(process.pid)) }, { keepAlive: true });

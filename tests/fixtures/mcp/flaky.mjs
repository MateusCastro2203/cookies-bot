// Exits at once the first time it is started; works from the second time on.
import { existsSync, writeFileSync } from 'node:fs';
import { serve, text } from './base.mjs';

const marker = process.argv[2];
if (!existsSync(marker)) {
  writeFileSync(marker, 'started once');
  process.exit(1);
}
serve({ pid: async () => text(String(process.pid)) });

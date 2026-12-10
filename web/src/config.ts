// Where the core is and the secret to talk to it.
// In the desktop app the preload script provides both. In a plain browser
// during development they can come from Vite env variables instead.

import type { ApiConfig } from './api.ts';

declare global {
  interface Window {
    cookies?: Partial<ApiConfig>;
  }
}

export function readConfig(): ApiConfig | null {
  const fromShell = window.cookies;
  if (fromShell?.apiBase && fromShell.token) {
    return { apiBase: fromShell.apiBase, token: fromShell.token };
  }
  const env = import.meta.env as Record<string, string | undefined>;
  if (env.VITE_COOKIES_API && env.VITE_COOKIES_TOKEN) {
    return { apiBase: env.VITE_COOKIES_API, token: env.VITE_COOKIES_TOKEN };
  }
  return null;
}

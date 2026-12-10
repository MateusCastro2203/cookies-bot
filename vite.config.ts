import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// The packaged window loads from file://, so the policy is baked into the
// built page. Dev keeps Vite's own scripts and websocket working by skipping it.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  'connect-src http://127.0.0.1:*',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'cookies-csp',
    apply: 'build',
    transformIndexHtml: (html) =>
      html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
  };
}

export default defineConfig({
  root: 'web',
  base: './',
  plugins: [react(), contentSecurityPolicy()],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
});

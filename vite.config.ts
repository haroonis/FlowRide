import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { headersFile } from './server/core/headers.ts';

// Preact (3 KB) stands in for React (~60 KB gzipped). The code is still written against the React API.
const preact = {
  'react-dom/client': 'preact/compat/client',
  'react-dom': 'preact/compat',
  'react/jsx-runtime': 'preact/jsx-runtime',
  'react/jsx-dev-runtime': 'preact/jsx-dev-runtime',
  react: 'preact/compat',
};

// Cloudflare serves the website files itself; _headers gives them the same security headers as the API.
const cloudflareHeaders = (): Plugin => ({
  name: 'flowride-headers',
  generateBundle() { this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile() }); },
});

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflareHeaders()],
  resolve: { alias: preact },
  build: { sourcemap: false, target: 'es2020', cssMinify: true },
  // `npm run dev`: the API runs on 3001 (scripts/dev.mjs), Vite serves the app on 3000.
  server: { port: 3000, proxy: { '/api': 'http://127.0.0.1:3001', '/.well-known': 'http://127.0.0.1:3001' } },
});

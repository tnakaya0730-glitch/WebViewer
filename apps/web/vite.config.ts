import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const coreEntry = fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url));
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp'
};

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@webviewer/core': coreEntry } },
  optimizeDeps: { exclude: ['@webviewer/core'] },
  worker: { format: 'es' },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders }
});

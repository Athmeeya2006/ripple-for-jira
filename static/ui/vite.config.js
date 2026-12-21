import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

// `vite build` makes the Forge bundle. `--mode preview` swaps the Forge
// bridge for a stand-in that runs Ripple's real backend code against a
// simulated Jira in the browser, for local design work and screenshots.
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@core': here('../../src/core'),
      ...(mode === 'preview' ? { '@forge/bridge': here('./src/dev/mockBridge.js') } : {}),
    },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify(mode === 'preview' ? 'development' : 'production') },
  server: { fs: { allow: [here('../..')] } },
  build: {
    outDir: mode === 'preview' ? 'preview-build' : 'build',
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
    sourcemap: false,
  },
}));

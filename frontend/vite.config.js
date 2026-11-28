import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
// Dependencies that change only when we deliberately upgrade them, split out of
// the app chunk so an ordinary code change doesn't invalidate ~160 kB gzip of
// cached vendor code for every returning visitor. Order matters: the first
// matching entry wins, and the trailing slash is load-bearing — `react/` must
// not also swallow `react-router/` or `react-dom/`.
//
// Deliberately NOT split per-package: react-dom and scheduler share a chunk with
// react because they are a single initialisation unit, and separating them is a
// well-known way to get an undefined-React error from cross-chunk ordering.
// Everything not listed here keeps Vite's default chunking, including the
// React.lazy route chunks, which continue to be emitted separately and simply
// import these as shared dependencies.
const VENDOR_CHUNKS = [
  ['react', /\/node_modules\/(react|react-dom|scheduler)\//],
  ['router', /\/node_modules\/(react-router|react-router-dom|@remix-run)\//],
  ['motion', /\/node_modules\/(framer-motion|motion-dom|motion-utils)\//],
  ['styling', /\/node_modules\/(tailwind-merge|clsx|class-variance-authority)\//],
];

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('/node_modules/')) return undefined;
          const match = VENDOR_CHUNKS.find(([, pattern]) => pattern.test(id));
          return match ? match[0] : undefined;
        },
      },
    },
  },
  server: {
    port: 5174,
  },
  test: {
    environment: 'jsdom',
    setupFiles: './src/test/setup.js',
    globals: true,
  },
});

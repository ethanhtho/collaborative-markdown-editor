import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// DESIGN §8.1: the browser always talks to its own origin; in dev, Vite proxies to the Node server.
const backend = process.env.BACKEND_PORT ?? '1234';

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': `http://localhost:${backend}`,
      '/ws': { target: `ws://localhost:${backend}`, ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});

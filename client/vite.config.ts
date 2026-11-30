import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// One origin in every mode (DESIGN.md 8.1): in dev, Vite proxies /api and /ws to the Node server.
export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['yjs'] },
  server: {
    proxy: {
      '/api': 'http://localhost:1234',
      '/ws': { target: 'ws://localhost:1234', ws: true }
    }
  }
})

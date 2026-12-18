import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** Dev: the API and socket.io run on the server (PORT, default 4000); Vite proxies them so cookies stay same-origin. */
const api = process.env.GF_API ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: api, changeOrigin: false },
      '/socket.io': { target: api, ws: true, changeOrigin: false },
    },
  },
  // Pre-bundled at start-up, so the first page load does not stop to optimise them and reload.
  optimizeDeps: { include: ['react', 'react-dom', 'react-dom/client', 'react-router-dom', 'socket.io-client'] },
  build: { outDir: 'dist', sourcemap: false },
});

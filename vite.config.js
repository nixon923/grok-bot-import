import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiPort = process.env.MOAR_API_PORT || 4317;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 4318,
    strictPort: true,
    proxy: {
      '/health': `http://127.0.0.1:${apiPort}`,
      '/bot': `http://127.0.0.1:${apiPort}`,
      '/api': `http://127.0.0.1:${apiPort}`,
      '/docs': `http://127.0.0.1:${apiPort}`,
      '/openapi.json': `http://127.0.0.1:${apiPort}`,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});

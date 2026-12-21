import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    // The dev server can read the whole workspace; keep it out of the demo's keys.
    fs: { deny: ['.env', '.env.*', '**/.git/**', '**/.secrets/**'] },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 2500 },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom/client'], markdown: ['react-markdown', 'remark-gfm'] },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4321',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://127.0.0.1:4321',
        changeOrigin: true,
      },
    },
  },
});

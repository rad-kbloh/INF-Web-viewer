import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // The preview is served through a proxied host name, so don't restrict it.
    allowedHosts: true,
    proxy: {
      '/api': {
        target: process.env.GATEWAY_URL || 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // The DICOM image loader spawns its decode worker with `new URL(...)`,
    // which must stay untouched for Vite to bundle it correctly.
    exclude: ['@cornerstonejs/dicom-image-loader'],
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
  },
});

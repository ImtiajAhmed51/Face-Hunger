import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react(), tailwindcss(), {
    name: 'face-hunger-offline-shell',
    apply: 'build',
    generateBundle(_options, bundle) {
      const publicShell = ['apple-touch-icon.png', 'favicon.ico', 'icon-192.png', 'icon-512.png', 'manifest.webmanifest'];
      const assets = [...Object.keys(bundle).filter(name => /\.(js|css)$/.test(name)), ...publicShell]
        .sort().map(name => '/' + name);
      const hash = createHash('sha256').update(JSON.stringify(assets));
      for (const file of ['index.html', 'public/sw.js', ...publicShell.map(name => 'public/' + name)]) {
        hash.update(readFileSync(new URL('./' + file, import.meta.url)));
      }
      const id = hash.digest('hex').slice(0, 16);
      this.emitFile({
        type: 'asset',
        fileName: 'sw-manifest.js',
        source: `self.FACE_HUNGER_SHELL = ${JSON.stringify({ id, assets })};\n`,
      });
    },
  }],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { proxy: { '/api': 'http://127.0.0.1:8765' } },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('@tanstack')) return 'query';
            if (id.includes('react-router') || id.includes('react-dom') || id.includes('/react/')) return 'react-vendor';
          }
        },
      },
    },
  },
  test: { include: ['src/**/*.test.{ts,tsx}'] },
});

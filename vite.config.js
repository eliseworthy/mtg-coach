import { defineConfig } from 'vite';
import { dirname, resolve } from 'node:path';
import { copyFileSync, mkdirSync } from 'node:fs';

const pages = ['index', 'admin', 'privacy'];
export default defineConfig({
  root: 'public',
  publicDir: false,
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rolldownOptions: { input: pages.map(page => resolve('public', page + '.html')) },
  },
  plugins: [{
    name: 'betta-static-files',
    writeBundle({ dir }) {
      for (const file of ['_headers', 'betta.svg', 'fonts/LICENSE.txt']) {
        const target = resolve(dir, file);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(resolve('public', file), target);
      }
    },
  }],
});

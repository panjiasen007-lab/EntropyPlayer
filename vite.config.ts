import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { i18nPlugin } from './tools/i18n-plugin.mjs';

export default defineConfig({
  base: './',
  // 源码级多语言：构建期把含中文的静态片段包成运行时翻译调用。
  plugins: [i18nPlugin()],
  server: { port: 5173, strictPort: false },
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        mini: fileURLToPath(new URL('./mini.html', import.meta.url)),
      },
    },
  },
});

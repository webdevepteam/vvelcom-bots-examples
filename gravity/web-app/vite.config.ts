import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

// Мини-апп должен открываться без сети: мессенджер сохраняет страницу целиком, но модули с import
// и картинки, созданные скриптом, офлайн не подхватываются. Поэтому весь билд — один index.html
// (скрипт, стили, спрайты и levels.mrg вшиты).
export default defineConfig({
  base: process.env.VITE_BASE ?? '/',
  plugins: [viteSingleFile()],
  build: {
    assetsInlineLimit: 100_000_000,
  },
  server: {
    port: 3000,
    fs: {
      allow: ['..'],
    },
  },
})

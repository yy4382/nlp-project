import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'
import pdfjsPackage from 'pdfjs-dist/package.json' with { type: 'json' }

const require = createRequire(import.meta.url)
const cmaps = normalizePath(join(dirname(require.resolve('pdfjs-dist/package.json')), 'cmaps'))

export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  resolve: { tsconfigPaths: true },
  plugins: [react(), tailwindcss(), viteStaticCopy({
    targets: [{ src: `${cmaps}/*`, dest: `assets/pdfjs-${pdfjsPackage.version}/cmaps`, rename: { stripBase: true } }],
  })],
  build: { outDir: '../dist/web', emptyOutDir: true },
})

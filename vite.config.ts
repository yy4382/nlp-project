import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'
import pdfjsPackage from 'pdfjs-dist/package.json' with { type: 'json' }

const require = createRequire(import.meta.url)
const pdfjsDirectory = normalizePath(dirname(require.resolve('pdfjs-dist/package.json')))
const pdfjsAssets = `assets/pdfjs-${pdfjsPackage.version}`

export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)),
  resolve: { tsconfigPaths: true },
  plugins: [react(), tailwindcss(), viteStaticCopy({
    targets: [
      { src: `${pdfjsDirectory}/cmaps/*`, dest: `${pdfjsAssets}/cmaps`, rename: { stripBase: true } },
      { src: `${pdfjsDirectory}/build/pdf{,.worker}.min.mjs`, dest: pdfjsAssets, rename: { stripBase: true } },
    ],
  })],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    rolldownOptions: {
      // PDF.js ships its minified browser module and worker at the same version.
      external: ['pdfjs-dist'],
      output: {
        paths: { 'pdfjs-dist': `/${pdfjsAssets}/pdf.min.mjs` },
        codeSplitting: {
          groups: [{ name: 'zod', test: /\/node_modules\/zod\// }],
        },
      },
    },
  },
})

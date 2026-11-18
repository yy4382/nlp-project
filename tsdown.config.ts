import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { 'paper-translate': './bin/paper-translate.ts' },
  platform: 'node',
  format: 'esm',
  target: 'node22.19',
  outDir: 'dist',
  fixedExtension: false,
  deps: { neverBundle: ['vite'] },
})

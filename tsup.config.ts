import { cpSync } from 'fs'
import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node18',
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  noExternal: [/.*/],
  external: ['electron'],
  outDir: 'dist',
  onSuccess: async () => {
    cpSync('src/icon.png', 'dist/icon.png')
  },
})

import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  resolve: { alias: { '@': fileURLToPath(new URL('../../../src/', import.meta.url)) } },
  test: {
    include: ['research/tauri-spike/coding/{activity-history,claude,codex,launch-ledger,tracked-agent-rpc}.test.ts', 'research/tauri-spike/coding/ActivityPage.test.tsx'],
  },
})

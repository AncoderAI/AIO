import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['research/tauri-spike/coding/{claude,codex}.test.ts'],
  },
})

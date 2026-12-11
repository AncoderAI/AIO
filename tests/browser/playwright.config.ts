import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  use: { channel: process.env.AIO_TEST_BROWSER_CHANNEL },
})

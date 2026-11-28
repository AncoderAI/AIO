import react from '@vitejs/plugin-react'
import { defineConfig, type IndexHtmlTransformResult } from 'vite'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export default defineConfig({
  root: repositoryRoot,
  base: './',
  plugins: [
    react(),
    {
      name: 'ancoder-tauri-workbench-html',
      transformIndexHtml: {
        order: 'pre',
        handler(html): IndexHtmlTransformResult {
          return html
            .replace(/<meta http-equiv="Content-Security-Policy"[^>]*\/>\s*/i, '')
            .replace('src="/src/main.tsx"', 'src="/research/tauri-spike/workbench-renderer.ts"')
        },
      },
    },
  ],
  resolve: {
    alias: {
      '@/pages/ActivityPage': resolve(repositoryRoot, 'research/tauri-spike/coding/ActivityPage.tsx'),
      '@': resolve(repositoryRoot, 'src'),
    },
  },
  build: {
    outDir: resolve(repositoryRoot, 'research/tauri-spike/workbench-dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(repositoryRoot, 'index.html'),
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('/@xterm/')) return 'terminal-vendor'
          if (id.includes('/react-markdown/') || id.includes('/remark-') || id.includes('/unified/')) return 'markdown-vendor'
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) return 'react-vendor'
          if (id.includes('/lucide-react/')) return 'icons-vendor'
          return undefined
        },
      },
    },
  },
})

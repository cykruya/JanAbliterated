import { defineConfig, mergeConfig } from 'vite'
import base from './vite.config'
const KEEP = /\/(powershell|shellscript|bash|bat|cpp|c|python|json|javascript|typescript|html|css|markdown|xml|sql|yaml|diff|ini|regex|glsl|cpp-macro|csharp|java|rust|go)\.mjs$/
export default defineConfig(() =>
  mergeConfig((base as any)({} as any), {
    plugins: [{
      name: 'demo', enforce: 'pre',
      resolveId(id: string) { if (id === 'mermaid' || id.startsWith('mermaid/')) return '\0no-mermaid' },
      load(id: string) {
        if (id === '\0no-mermaid') return 'export default { initialize() {}, parse: async () => true, render: async () => ({ svg: "" }) }'
        if (/@shikijs\/langs\/dist\//.test(id) && !KEEP.test(id)) return 'export default []'
      },
      transform(code: string, id: string) {
        // No server here: the page as it is, with what the address would say, and saving that does nothing.
        if (id.endsWith('/src/containers/McpSettingsPage.tsx')) {
          if (!code.includes('      src={page}\n')) throw new Error('demo')
          return code.replace('      src={page}\n', "      srcDoc={(window as any).__DEMO_PAGE__.replace('location.search', JSON.stringify(new URL(page).search)).replace('await fetch(', 'await (async () => ({ ok: true }))(')}\n")
        }
        if (!id.endsWith('/src/main.tsx')) return
        return code.replace("createRouter } from '@tanstack/react-router'", "createRouter, createMemoryHistory } from '@tanstack/react-router'")
          .replace('createRouter({ routeTree })', "createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [(window as any).__DEMO_ROUTE__ || '/'] }) })")
      },
    }],
    build: { cssCodeSplit: false, assetsInlineLimit: 1e8, chunkSizeWarningLimit: 1e6, modulePreload: false, rollupOptions: { output: { inlineDynamicImports: true } } },
  }))

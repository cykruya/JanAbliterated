/**
 * Builds the app for WebView2 96, the runtime the installer brings along: the
 * syntax is lowered by esbuild, the stylesheets by css.ts, and what the browser
 * lacks at run time is loaded before the app.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import type { Plugin } from 'vite'
import { backportCss } from './css.ts'
import type { HasQuery } from './has.ts'

const TARGET = 'chrome96'
const ENTRY = 'virtual:backport'

const compat = createRequire(import.meta.url)('core-js-compat/compat') as (
  options: object
) => { list: string[] }

export function backport(): Plugin {
  let backportFile: string
  return {
    name: 'backport',
    apply: 'build',
    enforce: 'post',

    config: () => ({
      build: { target: TARGET, cssTarget: TARGET },
      resolve: {
        alias: {
          'shiki/engine/javascript': path.join(
            import.meta.dirname,
            'regexEngine.ts'
          ),
        },
      },
    }),

    buildStart() {
      backportFile = this.emitFile({ type: 'chunk', id: ENTRY, name: 'backport' })
    },

    resolveId: (id) => (id === ENTRY ? `\0${ENTRY}` : undefined),

    load(id) {
      if (id !== `\0${ENTRY}`) return
      const { list } = compat({
        targets: 'chrome 96',
        modules: [/^es\./, /^web\.(structured-clone|url\.|url-search-params\.)/],
      })
      const files = list.map((m) => `core-js/modules/${m}.js`)
      files.push(path.join(import.meta.dirname, 'runtime.ts'))
      return files.map((f) => `import ${JSON.stringify(f)}`).join('\n')
    },

    // Module scripts run in the order they are written in, imports included.
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        {
          tag: 'script',
          attrs: { type: 'module', src: '/__backport__' },
          injectTo: 'head-prepend',
        },
      ],
    },

    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const queries: HasQuery[] = []
        for (const file of Object.values(bundle))
          if (file.type === 'asset' && file.fileName.endsWith('.css'))
            file.source = backportCss(String(file.source), queries)

        const entry = this.getFileName(backportFile)
        const chunk = bundle[entry]
        const page = bundle['index.html']
        if (chunk?.type !== 'chunk' || page?.type !== 'asset')
          throw new Error('The backport was not built')
        const json = JSON.stringify(JSON.stringify(queries))
        chunk.code = chunk.code.replace(/(["'`])__HAS_QUERIES__\1/, () => json)
        page.source = String(page.source).replace('/__backport__', `/${entry}`)
        if (!chunk.code.includes(json) || !page.source.includes(entry))
          throw new Error('The backport was not put in place')
      },
    },
  }
}

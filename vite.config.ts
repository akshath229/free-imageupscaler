import { defineConfig, type Plugin } from 'vite'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pages } from './content/pages.mjs'

const ortVersion = JSON.parse(readFileSync('node_modules/onnxruntime-web/package.json', 'utf8')).version

// Writes the service worker with the exact list of files the page needs offline.
// Models and the runtime are saved separately, by src/files.ts, when first used.
function serviceWorker(): Plugin {
  return {
    name: 'service-worker', apply: 'build',
    closeBundle() {
      const list = (d: string): string[] => readdirSync('dist/' + d, { withFileTypes: true })
        .flatMap(e => e.isDirectory() ? list(d + e.name + '/') : [d + e.name])
      const files = list('').filter(f => !/^(_headers|sw\.js|404\.html|robots\.txt|sitemap\.xml|licenses\.txt|google[0-9a-f]+\.html|share\.jpg)$|\.bin$|\.onnx$|models\.json$|\.map$/.test(f)
        && !/latin-ext|vietnamese/.test(f))
      const hash = createHash('sha256')
      files.forEach(f => hash.update(readFileSync('dist/' + f)))
      const urls = files.map(f => '/' + f.replace(/(^|\/)index\.html$/, '$1'))
      writeFileSync('dist/sw.js', readFileSync('src/sw.template.js', 'utf8')
        .replace('__VERSION__', hash.digest('hex').slice(0, 12)).replace('__FILES__', JSON.stringify(urls)))
    },
  }
}
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }
export default defineConfig({
  define: { __ORT_VERSION__: JSON.stringify(ortVersion) },
  build: { target: 'es2022', assetsInlineLimit: 0, rolldownOptions: { input: pages.map(p => '.' + p.path + 'index.html') } },
  worker: { format: 'es' },
  server: { headers: isolation },
  plugins: [serviceWorker()],
})

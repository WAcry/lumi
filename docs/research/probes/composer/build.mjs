import { build } from 'vite'
import { gzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'

for (const id of ['pm', 'cm']) {
  const { output } = await build({
    base: './', logLevel: 'warn',
    build: {
      outDir: 'dist/' + id, emptyOutDir: false,
      rolldownOptions: { input: id + '.html' },
    },
  })
  const size = { js: 0, css: 0 }
  for (const file of output) {
    if (file.type === 'chunk') size.js += gzipSync(file.code).length
    else if (file.fileName.endsWith('.css')) size.css += gzipSync(file.source).length
  }
  console.log(id, 'gzip bytes', size, 'sum', size.js + size.css)
}

for (const file of ['pm.ts', 'cm.ts', 'parts.tsx', 'composer.ts', 'suggest.ts', 'transfer.ts']) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() && !line.trim().startsWith('//'))
  console.log(file, lines.length, 'non-blank, non-comment lines')
}

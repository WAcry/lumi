import { defineConfig, type PreviewServer, type ViteDevServer } from 'vite'

// Local fixture endpoint shared by the interactive probes and production-build tests.
const catalog = {
  '@': [
    { type: 'thread', id: 'Atlas' },
    { type: 'file', path: 'src/editor.ts' },
    { type: 'file', path: 'docs/' },
  ],
  '$': [
    { type: 'skill', name: 'review' },
    { type: 'tool', server: 'repo', name: 'search' },
  ],
  '/': [{ type: 'text', text: '/clear ' }, { type: 'text', text: '/help ' }],
}

function search(server: ViteDevServer | PreviewServer) {
  server.middlewares.use('/search', (req, res) => {
    const params = new URL(req.url!, 'http://localhost').searchParams
    const trigger = params.get('trigger')
    const query = (params.get('q') ?? '').toLowerCase()
    const items = trigger === '@' || trigger === '$' || trigger === '/' ? catalog[trigger] : []
    const matches = items.filter(({ type, ...fields }) => {
      const label = Object.values(fields).join(':').toLowerCase()
      let i = -1
      return [...query].every(char => (i = label.indexOf(char, i + 1)) !== -1)
    })
    res.setHeader('Content-Type', 'application/json')
    setTimeout(() => res.end(JSON.stringify(matches)), query ? 20 : 80)
  })
}

export default defineConfig({
  plugins: [{ name: 'local-search', configureServer: search, configurePreviewServer: search }],
})

import { projectKey, type Library } from './library'
import { folderName, mainThread, type MachineIndex } from './sidebar'

interface Title {
  name: string
  detail?: string
  short: string
}

// Compute once per machine snapshot, not once per pane or search hit.
// Archived checkouts still disambiguate a name in search and recent paths.
const labels = new WeakMap<MachineIndex, {
  home?: string
  names?: Library['projectNames']
  titles: Map<string, Title>
}>()

export function projectTitles(index: MachineIndex, library?: Pick<Library, 'projectNames'>) {
  const names = library?.projectNames
  const home = index.connection.machine?.home
  const saved = labels.get(index)
  if (saved && saved.names === names && saved.home === home) return saved.titles

  const titles = new Map<string, Title>()
  const paths = new Map<string, string[]>()
  for (const t of index.threads.values()) {
    const dir = t.cwd
    if (!dir || titles.has(dir) || !mainThread(t) && !t.pinned) continue
    const custom = names?.size && names.get(projectKey(index, dir))
    const name = custom || (dir === home ? '主目录' : folderName(dir))
    titles.set(dir, { name, short: name })
    const list = paths.get(name)
    if (list) list.push(dir)
    else paths.set(name, [dir])
  }

  for (const dirs of paths.values()) {
    if (dirs.length < 2) continue
    // Walk from the leaf up. Each checkout gets the shortest parent
    // suffix that identifies it, even in a deeply nested monorepo.
    const counts = new Map<string, number>()
    const parents = dirs.map(dir => {
      const parts = dir.split(/[\\/]+/).filter(Boolean)
      if (parts.at(-1) === titles.get(dir)!.name) parts.pop()
      let suffix = ''
      return parts.reverse().map(part => {
        suffix = suffix ? part + '/' + suffix : part
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1)
        return suffix
      })
    })
    dirs.forEach((dir, i) => {
      const title = titles.get(dir)!
      const path = parents[i]
      const detail = path.find(s => counts.get(s) === 1) ?? path.at(-1)
      title.detail = detail ?? dir
      title.short = detail ? detail + '/' + title.name : dir
    })
  }
  labels.set(index, { home, names, titles })
  return titles
}

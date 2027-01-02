import { useState } from 'react'
import { ArrowDown, ArrowUp, Check, Folder, FolderMinus, FolderPlus, Layers3, ListChecks, Pencil, Pin, PinOff, Plus, SquarePen, X } from 'lucide-react'
import { arrange, dissolve, projectRef, type Group, type Library } from '../../shared/library'
import type { MachineIndex, ThreadRef } from '../../shared/sidebar'
import { filters, matches, orderedProjects, type Catalog, type Entry, type Filter, type Project } from '../../shared/catalog'
import { machineName } from '../commands/search'
import type { Start } from '../composer/drafts'
import type { IndexStore } from '../indexStore'
import type { LibraryStore } from './store'
import { Popup, type Point } from './Popup'
import { Picker, type Choice } from './Picker'
import { eligible } from './selection'

export type Panel = { point: Point } & (
  | { page: 'projects' | 'view' }
  | { page: 'project' | 'nameProject', project: Project }
  | { page: 'group' | 'rename' | 'dissolve', group: Group }
  | { page: 'create' | 'move', entries: Entry[], hidden?: number }
  | { page: 'done', targets: ThreadRef[], skipped: number, hidden: number }
)

const titles = {
  view: '侧栏显示', group: '任务组操作', rename: '重命名任务组', dissolve: '解散任务组',
  project: '项目操作', nameProject: '项目显示名称', projects: '切换项目', create: '新建任务组', move: '移到任务组', done: '批量搞定',
}

interface Props {
  panel: Panel
  library: Library
  storage: LibraryStore
  organize: IndexStore['organize']
  data: Catalog
  machines: MachineIndex[]
  filter: Filter
  filterBy(filter: Filter): void
  show(panel: Panel): void
  compose(start?: Start): void
  start(items: Entry[]): void
  finish(items: ThreadRef[]): void
  close(): void
  updated(): void
}

export function Organization({ panel, library, storage, organize, data, machines, filter, filterBy, show, compose, start, finish, close, updated }: Props) {
  const { point, page } = panel
  const title = titles[page]
  const [error, setError] = useState('')
  const unread = [...data.items.values()].filter(t => t.unread && (!library.project || t.project === library.project.id))
  function assign(entries: Entry[], group?: Group) {
    const keys = new Set(entries.map(t => t.key))
    organize(group ? entries.length ? '已移到 ' + group.name : '已新建 ' + group.name : '已移出分组',
      prev => arrange(entries.length ? prev : { ...prev, project: undefined }, machines, keys, group))
    if (!entries.length) filterBy('all')
    updated()
  }
  function focus(project?: Project) {
    storage.update(prev => ({ ...prev, project: project && projectRef(project) }))
    filterBy('all')
    close()
  }
  function content() {
    switch (panel.page) {
      case 'projects': {
        const projects = orderedProjects(data.projects, library)
        const choices: Choice[] = [{
          id: '', name: '全部项目', icon: Layers3, selected: !library.project, count: projects.length,
        }, ...projects.map(p => ({
          id: p.id, name: p.name, detail: [machineName(p.index), p.cwd].filter(Boolean).join(' · '),
          hint: p.index.host + ' ' + p.cwd, count: p.total, icon: p.pinned ? Pin : Folder, selected: p.id === library.project?.id,
          draft: library.drafts.has(p.id),
        }))]
        // A project may have no live sessions after archiving its last one.
        // Keep unfinished drafts reachable from the project picker.
        for (const [id, p] of library.drafts) {
          if (!data.projects.has(id)) choices.push({ id, name: library.projectNames.get(id) ?? p.name,
            detail: [p.host || '本机', p.cwd].join(' · '), draft: true, selected: library.project?.id === id, icon: Folder })
        }
        return <Picker label="搜索项目、路径或机器" detailed choices={choices} choose={id => {
          const project = data.projects.get(id)
          const draft = library.drafts.get(id)
          if (!project && draft) {
            storage.update(prev => ({ ...prev, project: draft }))
            filterBy('all')
            updated()
            compose()
          } else focus(project)
        }} />
      }
      case 'project': {
        const { project } = panel
        const { id, pinned } = project
        const members = data.threads.filter(t => t.project === id && eligible(t) && matches(t, library, filter))
        return <>
          <strong>{project.name}</strong>
          <p className="project-path">{[machineName(project.index), project.cwd].filter(Boolean).join(' · ')}</p>
          <button onClick={() => { close(); compose({ at: projectRef(project) }) }}><SquarePen size={15} />在此项目新建</button>
          <button onClick={() => focus(project)}><Folder size={15} />只看此项目</button>
          <button disabled={!members.length} onClick={() => { start(members); close() }}><ListChecks size={16} />选择项目会话</button>
          <hr />
          <button onClick={() => {
            storage.update(prev => ({ ...prev, projectPins: pinned
              ? prev.projectPins.filter(item => item !== id) : [id, ...prev.projectPins] }))
            close()
          }}>{pinned ? <PinOff size={14} /> : <Pin size={14} />}{pinned ? '取消置顶' : '置顶'}</button>
          <button onClick={() => show({ page: 'nameProject', point, project })}><Pencil size={14} />更改显示名称</button>
        </>
      }
      case 'nameProject': {
        const { project } = panel
        function rename(name: string) {
          storage.update(prev => {
            const projectNames = new Map(prev.projectNames)
            if (name) projectNames.set(project.id, name)
            else projectNames.delete(project.id)
            return { ...prev, projectNames }
          })
          close()
        }
        return <form onSubmit={e => {
          e.preventDefault()
          rename(String(new FormData(e.currentTarget).get('title')).trim())
        }}>
          <strong>{title}</strong>
          <input name="title" aria-label={title} maxLength={60} defaultValue={project.name} onFocus={e => e.target.select()} />
          <p className="project-path">{project.cwd}</p>
          <div className="library-confirm">
            {library.projectNames.has(project.id) && <button type="button" onClick={() => rename('')}>恢复目录名</button>}
            <button type="button" onClick={close}>取消</button>
            <button type="submit">保存</button>
          </div>
        </form>
      }
      case 'view': return <>
        <strong>筛选</strong>
        {(Object.keys(filters) as Filter[]).map(key => <button key={key} onClick={() => { filterBy(key); updated() }}>
          {filters[key].label}{filter === key && <Check size={14} />}</button>)}
        {unread.length > 0 && <><hr /><button onClick={() => {
          storage.markRead(unread.map(({ key, thread }) => [key, thread.replyAt!] as const))
          updated()
        }}>全部标为已读<small>{unread.length}</small></button></>}
        <hr />
        <strong>全部项目</strong>
        {(['projects', 'recent'] as const).map(view => <button key={view} onClick={() => {
          storage.update(prev => ({ ...prev, view, project: undefined }))
          updated()
        }}>{view === 'projects' ? '按项目分组' : '按最近活动排列'}{library.view === view && <Check size={14} />}</button>)}
      </>
      case 'move': {
        const choices: Choice[] = library.groups.map(({ name, id }) => ({ name, id, icon: Folder }))
        const { entries } = panel
        const create = <button onClick={() => show({ page: 'create', point, entries, hidden: panel.hidden })}>
          <FolderPlus size={15} />新建任务组
        </button>
        const canDetach = entries.some(t => t.family.startsWith('group:') || t.family !== t.key && !!t.thread.forkedFrom)
        return <>
          {!!panel.hidden && <p>已选 {entries.length} 个，含隐藏的 {panel.hidden} 个</p>}
          {choices.length ? <Picker label="查找任务组" choices={choices}
            choose={id => assign(entries, library.groups.find(g => g.id === id))}
            create={name => assign(entries, { id: 'group:' + crypto.randomUUID(), name })}>
            <hr />
            {create}
          </Picker> : create}
          {canDetach && <button onClick={() => assign(entries)}><FolderMinus size={15} />移出分组</button>}
        </>
      }
      case 'group': {
        const { group } = panel
        const at = library.groups.indexOf(group)
        const members = data.threads.filter(t => t.family === group.id && eligible(t) && matches(t, library, filter))
        function shift(delta: number) {
          storage.update(prev => {
            const groups = [...prev.groups]
            groups.splice(at, 1)
            groups.splice(at + delta, 0, group)
            return { ...prev, groups }
          })
          close()
        }
        return <>
          <button onClick={() => show({ page: 'rename', point, group })}><Pencil size={14} />重命名</button>
          <button disabled={!members.length} onClick={() => { start(members); close() }}><ListChecks size={16} />选择组内会话</button>
          {library.groups.length > 1 && <>
            <button disabled={at <= 0} onClick={() => shift(-1)}><ArrowUp size={14} />上移</button>
            <button disabled={at === library.groups.length - 1} onClick={() => shift(1)}><ArrowDown size={14} />下移</button>
          </>}
          <hr />
          <button onClick={() => show({ page: 'dissolve', point, group })}><FolderMinus size={15} />解散任务组</button>
        </>
      }
      case 'dissolve': return <>
        <strong>解散“{panel.group.name}”？</strong>
        <p>所有会话都会保留，按原项目和分叉关系显示。</p>
        <div className="library-confirm">
          <button onClick={close}>取消</button>
          <button onClick={() => { organize('已解散 ' + panel.group.name, prev => dissolve(prev, panel.group.id, machines)); close() }}>解散</button>
        </div>
      </>
      case 'create':
      case 'rename': {
        const existing = panel.page === 'rename' && panel.group
        return <form onSubmit={e => {
          e.preventDefault()
          const name = String(new FormData(e.currentTarget).get('title')).trim()
          if (!name) return setError('请输入组名')
          if (library.groups.some(g => g !== existing && g.name === name)) return setError('已有同名任务组')
          if (panel.page === 'rename') {
            storage.update(prev => ({ ...prev, groups: prev.groups.map(g => g.id === panel.group.id ? { ...g, name } : g) }))
            close()
          } else if (panel.page === 'create') assign(panel.entries, { id: 'group:' + crypto.randomUUID(), name })
        }}>
          <strong>{title}</strong>
          {/* Enter right after a drop is enough. Typing replaces the suggestion. */}
          <input name="title" aria-label="任务组名称" placeholder="任务组名称" maxLength={60}
            defaultValue={existing ? existing.name : panel.page === 'create' ? panel.entries[0]?.label.slice(0, 60) : ''} onFocus={e => e.target.select()} />
          {panel.page === 'create' && <p>{panel.entries.length ? '移入 ' + panel.entries.length + ' 个会话' : '把会话拖进组里，工作目录保持不变。'}</p>}
          {error && <p role="alert">{error}</p>}
          <div className="library-confirm">
            <button type="button" onClick={close}><X size={13} />取消</button>
            <button>{existing ? <Check size={13} /> : <Plus size={13} />}{existing ? '保存' : '创建'}</button>
          </div>
        </form>
      }
      case 'done': return <>
        <strong>搞定 {panel.targets.length} 个会话？</strong>
        {!!panel.hidden && <p>已展开全部选择，包含之前隐藏的 {panel.hidden} 个会话。</p>}
        <p>可以随时从“已搞定”找回。{panel.skipped > 0 && '另有 ' + panel.skipped + ' 个会话在工作、待处理或状态有变化，将保留。'}</p>
        <div className="library-confirm">
          <button onClick={close}>取消</button>
          <button onClick={() => { finish(panel.targets); updated() }}>搞定</button>
        </div>
      </>
    }
  }
  return <Popup label={title} point={point} close={close} wide={page === 'projects' || page === 'move' && !!library.groups.length}>
    {content()}
  </Popup>
}

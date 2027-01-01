import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Archive, Check, ChevronDown, ChevronRight, Ellipsis, Folder, FolderInput, FolderPlus, Layers3, ListChecks, ListFilter,
  PanelLeftClose, PanelLeftOpen, Pin, Search, Settings, SquarePen, Undo2, Workflow, X,
} from 'lucide-react'
import { catalog, filters, holding, sidebarRows, type Entry, type Filter, type Hold, type Row } from '../../shared/catalog'
import { identity, projectRef } from '../../shared/library'
import { visibleOwner, type MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import { selected as select, type Layout } from '../strip/layout'
import { useReminderClock } from '../useReminderClock'
import { at } from './Popup'
import { SidebarList } from './SidebarList'
import { Organization, type Panel } from './Organization'
import { canFinish, eligible, useBatch, useSelection } from './selection'
import { useOrganizeDrag } from './useOrganizeDrag'
import './sidebar.css'

interface Props {
  store: IndexStore
  machines: MachineIndex[]
  layout: Layout
  mac: boolean
  collapsed: boolean
  toggle(): void
  settings(): void
  map: boolean
  compose(): void
  notice: ReactNode
}

export function Sidebar({ store, machines, layout, mac, collapsed, toggle, settings, map, compose, notice }: Props) {
  const library = useSyncExternalStore(store.library.subscribe, store.library.getSnapshot)
  const [filter, setFilter] = useState<Filter>('all')
  const [review, setReview] = useState(false)
  const [panel, show] = useState<Panel>()
  const multi = useSelection()
  const batch = useBatch(store)
  const now = useReminderClock(machines)
  const [hold, setHold] = useState<Hold>()
  const data = useMemo(() => catalog(machines, library, now, hold), [machines, hold, library.placements, now, library.pins, library.read, library.projectNames, library.projectPins])
  const current = select(layout)
  const machine = machines.find(m => m.host === current.host)
  const owner = machine && current.thread && visibleOwner(machine, current.thread, now)
  const focused = owner && machine ? identity(machine, owner) : undefined
  const opened = useMemo(() => {
    const set = new Set<string>()
    for (const p of layout.panes) {
      const index = machines.find(m => m.host === p.host)
      if (index && p.thread) set.add(identity(index, p.thread))
    }
    return set
  }, [layout.panes, machines])
  const rows = useMemo(() => sidebarRows(data, library, filter, focused), [data, library, filter, focused])
  const selected = multi.selected
  const picked: Entry[] = []
  if (selected) for (const id of selected.keys()) {
    const item = data.items.get(id)
    if (item && !item.thread.archived && eligible(item)) picked.push(item)
  }
  const reviewing = !!selected && review && !!picked.length
  const listed = selected && new Set(rows.filter(r => r.kind === 'thread').map(r => r.key))
  const hidden = !reviewing && listed ? picked.filter(t => !listed.has(t.key)).length : 0
  const visible: Row[] = reviewing ? picked.map(item => ({
    kind: 'thread', key: item.key, item, label: item.label, level: 1, parent: 'recent',
  })) : rows
  const finishable = picked.flatMap(item => {
    const ref = selected!.get(item.key)!
    return canFinish(item) && ref.expected === (item.thread.triageVersion ?? 0) ? [ref] : []
  })
  const drag = useOrganizeDrag(store, library, machines, data, show)
  const project = library.project ? data.projects.get(library.project.id) : undefined
  const projectName = library.project ? project?.name ?? library.projectNames.get(library.project.id) ?? library.project.name : '全部项目'
  const local = machines[0].connection
  const online = data.origins.filter(m => m.connection.state === 'online')
  const single = data.origins.length === 1
  const connected = single ? local.state === 'online' ? '本机' : local.state === 'connecting' ? '连接中…' : '重连中…'
    : online.length + '/' + data.origins.length + ' 在线'

  useEffect(() => {
    if (!selected || selected.size === 0) setReview(false)
    if (!selected) return
    function cancel(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing && !document.querySelector('dialog[open]')) multi.end()
    }
    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [selected])

  function toggleSection(row: Row) {
    if (row.project && !row.count) {
      const project = projectRef(row.project)
      setFilter('all')
      setReview(false)
      store.library.update(prev => ({ ...prev, project }))
      compose()
      return
    }
    const key = row.kind === 'thread' ? 'family:' + row.item!.family : row.kind === 'more' ? row.parent! : row.key
    store.library.update(prev => ({ ...prev, fold: new Map(prev.fold).set(key, row.expanded ?? false) }))
  }
  function addGroup(button: HTMLElement) {
    show({ point: at(button), page: 'create', entries: [] })
  }
  function clearScope() {
    setReview(false)
    if (filter !== 'all') setFilter('all')
    else store.library.update(prev => ({ ...prev, project: undefined }))
  }

  return <>
    <header>
      <button className="workspace-name" aria-label={'切换项目 · ' + projectName} title={project?.cwd || '切换项目'}
        aria-haspopup="dialog" onClick={e => show({ page: 'projects', point: at(e.currentTarget) })}>
        {library.project ? <Folder size={15} /> : <Layers3 size={15} />}
        <span>{projectName}</span><ChevronDown size={12} />
      </button>
      <button className="toggle" aria-label={collapsed ? '固定侧边栏' : '折叠侧边栏'}
        title={mac ? '⌘B' : 'Ctrl+B'} onClick={toggle}>
        {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
      </button>
    </header>
    <div className="library-toolbar">
      <button className="search" onClick={() => window.dispatchEvent(new Event('lumi-search'))}>
        <Search size={15} />搜索<kbd>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <button aria-label="侧栏显示" title="筛选和排列" data-on={filter !== 'all'}
        onClick={e => show({ page: 'view', point: at(e.currentTarget) })}><ListFilter size={16} /></button>
      <button aria-label="新建线程" title={'新建线程（' + (mac ? '⌘N' : 'Ctrl N') + '）'} onClick={compose}>
        <SquarePen size={16} />
      </button>
      <div className="pin-target" {...drag.pin}><Pin size={14} />拖到这里置顶</div>
    </div>
    {(library.project || filter !== 'all') && <div className="library-scope">
      <button className="scope-clear" title={filter !== 'all' ? '清除筛选' : '显示全部项目'} onClick={clearScope}>
        <span>{filters[filter].scope ||
          [project?.index.host ?? library.project?.host, library.project?.cwd || library.project?.name].filter(Boolean).join(' · ')}</span>
        <X size={13} />
      </button>
      {project && <button title="项目操作" aria-label={projectName + ' 项目操作'} aria-haspopup="dialog"
        onClick={e => show({ page: 'project', project, point: at(e.currentTarget) })}><Ellipsis size={15} /></button>}
    </div>}
    {selected && <div className="selection-bar">
      <button title="全选当前列表" aria-label="全选当前列表" disabled={reviewing} onClick={() => multi.include(
        rows.flatMap(r => r.kind === 'thread' && r.item ? [r.item] : []))}><ListChecks size={15} /></button>
      <button className="review-selection" data-review={reviewing} disabled={!picked.length}
        title={reviewing ? '返回列表' : '查看已选会话'} aria-label={reviewing ? '返回列表' : '查看已选会话'}
        aria-description={'已选 ' + picked.length + ' 个会话' + (hidden ? '，其中隐藏 ' + hidden + ' 个' : '')}
        onClick={() => setReview(value => !value)}>
        <span>{reviewing ? '返回 · ' + picked.length : '已选 ' + picked.length}</span>
        {!!hidden && <span>隐藏 {hidden}</span>}
      </button>
      <button title="移到任务组" aria-label="移到任务组" disabled={!picked.length}
        onClick={e => show({ page: 'move', entries: picked, hidden, point: at(e.currentTarget) })}>
        <FolderInput size={15} />
      </button>
      <button title={finishable.length ? '搞定 ' + finishable.length + ' 个空闲会话' : '仅可搞定空闲会话'}
        aria-label="批量搞定" disabled={!finishable.length || batch.busy}
        onClick={e => {
          // Reveal the whole selection while the explicit confirmation is
          // open, including items kept across project switches and folds.
          if (hidden) setReview(true)
          show({ page: 'done', point: at(e.currentTarget), targets: finishable,
            skipped: selected.size - finishable.length, hidden })
        }}>
        <Check size={15} />
      </button>
      <button aria-label="结束多选" title="结束多选 · Esc" onClick={multi.end}><X size={15} /></button>
    </div>}
    <SidebarList store={store} mac={mac} rows={visible} current={focused} opened={opened} now={now}
      still={on => setHold(on ? holding(data) : undefined)}
      projects={!library.project || reviewing ? data.projects : undefined} filter={filter} clearFilter={() => setFilter('all')}
      view={JSON.stringify([library.view, library.project, filter, reviewing])} toggle={toggleSection} show={show} drag={drag} multi={multi} />
    {!!data.archiveCount && <button className="archive-link" data-kind="archive" title="查看在 Lumi 中归档的会话"
      onClick={() => window.dispatchEvent(new CustomEvent('lumi-search', { detail: 'archive' }))}>
      <Archive size={14} />已搞定<span>{data.archiveCount}</span><ChevronRight size={13} />
    </button>}
    {notice}
    {batch.receipt && <div className="archive-undo" role="status">
      <span>已搞定 {batch.receipt.length} 个会话</span>
      <button onClick={() => void batch.apply(batch.receipt!, false)}><Undo2 size={14} />撤销</button>
    </div>}
    <footer>
      <button className="machine-status" onClick={settings} aria-label="机器与连接" title={data.origins.map(m =>
        (m.host || '本机') + ' · ' + (m.connection.error || (m.connection.state === 'online' ? '在线' : '连接中'))).join('\n')}>
        <span className="connections">{data.origins.slice(0, 3).map(m =>
          <span key={m.host} className="dot" data-state={m.connection.state} title={m.host || '本机'} />)}</span>
        <span>{connected}</span>
      </button>
      <button aria-label="新建任务组" title="新建任务组" onClick={e => addGroup(e.currentTarget)}>
        <FolderPlus size={16} />
      </button>
      <button aria-label="多选整理" title="多选整理" aria-pressed={!!selected} onClick={() => selected ? multi.end() : multi.begin()}>
        <ListChecks size={17} />
      </button>
      <button aria-label="Agent 地图" aria-pressed={map} disabled={!current.thread && !map} title={map ? '关闭地图 · Esc' : '查看当前会话的 Agent 地图'}
        onClick={() => window.dispatchEvent(new CustomEvent('lumi-map', { detail: map ? undefined : current }))}>
        <Workflow size={15} />
      </button>
      <button aria-label="设置" title={mac ? '⌘,' : 'Ctrl+,'} onClick={settings}><Settings size={16} /></button>
    </footer>
    {panel && <Organization panel={panel} key={panel.page} show={show} library={library} storage={store.library}
      data={data} machines={machines} filter={filter} filterBy={next => { setReview(false); setFilter(next) }} start={multi.include} compose={compose}
      finish={items => void batch.apply(items, true)} close={() => show(undefined)}
      updated={() => { show(undefined); multi.end() }} />}
  </>
}

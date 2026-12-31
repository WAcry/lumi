import { useLayoutEffect } from 'react'
import { matches } from '../commands/terms'
import { Part, useBlockState } from './blockState'
import { Check, ChevronRight, FileDiff, FileMinus, FilePlus, Terminal } from 'lucide-react'
import type { FileChange, Tool } from '../threadStore'
import { CopyButton } from './Content'
import { Output } from './Output'

function compactPath(path: string, cwd?: string) {
  const dir = cwd?.replace(/[\\/]+$/, '')
  return dir && path.startsWith(dir) && /[\\/]/.test(path[dir.length] ?? '') ? path.slice(dir.length + 1) : path
}

function ToolResult({ tool }: { tool: Tool }) {
  if (!tool.status) return <small>运行中</small>
  if (tool.status === 'denied') return <small className="tool-error">已拒绝</small>
  if (tool.status === 'unknown') return <small>未收到结果</small>
  if (tool.status === 'error' || tool.exitCode) {
    return <small className="tool-error">出错{tool.exitCode != null && ' · ' + tool.exitCode}</small>
  }
  if (shell(tool.name) && tool.status === 'ok') {
    const label = tool.exitCode === 0 ? '命令成功 · 退出码 0' : '命令成功'
    return <Check size={14} aria-label={label} className="command-success"><title>{label}</title></Check>
  }
  return null
}

// A search opens the matching branch once. The reader can still close it.
function useExpansion(slot: 'group' | 'diff' | 'tool', reveal?: string[]) {
  const state = useBlockState(slot, false)
  useLayoutEffect(() => {
    if (reveal && !state[0]) state[1](true)
  }, [reveal])
  return state
}

function filePath(change: FileChange) {
  return change.path + (change.moveTo ? ' → ' + change.moveTo : '')
}

export function Diff({ code, change, cwd, tool, reveal }: {
  code: string, change?: FileChange, cwd?: string, tool?: Tool, reveal?: string[]
}) {
  const [open, setOpen] = useExpansion('diff', reveal)
  const path = change?.path || code.match(/^\+\+\+ (?:b\/)?([^\t\n]+)/m)?.[1] || '文件变更'
  const file = reveal && change ? filePath(change) : compactPath(path, cwd) + (change?.moveTo ? ' → ' + compactPath(change.moveTo, cwd) : '')
  const added = change?.added ?? (code.match(/^\+(?!\+\+ )/gm)?.length ?? 0)
  const removed = change?.removed ?? (code.match(/^-(?!-- )/gm)?.length ?? 0)
  const Icon = change?.kind === 'add' ? FilePlus : change?.kind === 'delete' ? FileMinus : FileDiff
  const action = change?.kind === 'add' ? '新增' : change?.kind === 'delete' ? '删除' : change?.moveTo ? '移动' : '修改'
  return <div className="diff">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)} title={path}>
      <ChevronRight size={13} /><Icon size={14} />{action}<span data-search-text={!!reveal || undefined}><bdi>{file}</bdi></span>
      {(added > 0 || removed > 0) && <><b>+{added}</b><b>−{removed}</b></>}
      {tool && <ToolResult tool={tool} />}
    </button>
    {open && <>
      {code && <Output text={code} diff truncated={change?.truncated} />}
      {change?.truncated ? <small>改动较大，预览已截短</small>
        : !code && (!tool || tool.status === 'ok') && <small>{change?.moveTo ? '文件已移动' : '操作已完成，未返回差异内容'}</small>}
    </>}
  </div>
}

const shell = (name: string) => ['Bash', 'PowerShell', 'commandExecution'].includes(name)
const edit = (name: string) => ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'fileChange'].includes(name)

function summary(tools: Tool[]) {
  let commands = 0, reads = 0, edits = 0
  const files = new Set<string>()
  for (const tool of tools) {
    if (shell(tool.name)) commands++
    if (['Read', 'imageView'].includes(tool.name)) reads++
    if (edit(tool.name)) {
      edits++
      if (tool.status === 'ok') {
        if (tool.changes?.length) for (const file of tool.changes) files.add(file.moveTo ?? file.path)
        else files.add(tool.title)
      }
    }
  }
  const other = tools.length - commands - reads - edits
  const running = tools.some(t => !t.status)
  return [
    commands && (running ? '运行 ' : '运行了 ') + commands + ' 个命令',
    reads && (running ? '读取 ' : '读了 ') + reads + ' 个文件',
    files.size && '修改了 ' + files.size + ' 个文件',
    edits && !files.size && edits + ' 次文件操作',
    other && (running ? '调用 ' : '调用了 ') + other + ' 次工具',
  ].filter(Boolean).join('，')
}

// Strip only the outer shell launcher in the preview. The expanded command
// stays byte-for-byte as supplied by the client.
function commandPreview(raw: string) {
  return raw.replace(/^(?:"(?:[^"]*[/\\])?(?:pwsh|powershell)(?:\.exe)?"|(?:\S*[/\\])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-NoProfile\s+)?-(?:Command|c)\s+/i, '')
    .replace(/^(?:\S*\/)?(?:ba|z)?sh\s+-[a-z]*c\s+/i, '')
    .replace(/^(['"])([\s\S]*)\1$/, '$2').trim().replace(/\s+/g, ' ')
}

function Call({ tool, cwd, reveal }: { tool: Tool, cwd?: string, reveal?: string[] }) {
  const [open, setOpen] = useExpansion('tool', reveal)
  if (tool.changes?.length) {
    // A multi-file patch has one receipt. Prefer the path matching most
    // query terms, keeping other files folded even for common prefixes.
    let best = -1, score = 0
    if (reveal) tool.changes.forEach((file, i) => {
      const path = filePath(file)
      const n = reveal.filter(term => matches(path, [term]).length).length
      if (n > score) { score = n; best = i }
    })
    return <>{tool.changes.map((file, i) =>
      <Part key={i} index={i}><Diff change={file} code={file.diff ?? ''} cwd={cwd} tool={tool}
        reveal={i === best ? reveal : undefined} /></Part>)}
      {tool.truncated && <small>部分文件改动未显示</small>}</>
  }
  const running = !tool.status
  const partialCommand = tool.commandTruncated || tool.truncated
  const title = tool.command ? commandPreview(tool.command) : tool.title || tool.name
  const canExpand = !!(tool.output || tool.command || tool.title)
  return <div className="tool">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)} disabled={!canExpand} title={title}>
      <ChevronRight size={13} />{shell(tool.name) && <Terminal size={14} />}
      <span data-search-text={!!reveal && !tool.command || undefined}><bdi>{title}</bdi></span>
      <ToolResult tool={tool} />
    </button>
    {open && <div className="tool-details">
      {tool.command && <div className="tool-command">
        <code data-search-text={!!reveal || undefined}>{tool.command}</code>
        {!partialCommand && <CopyButton label="复制命令" text={tool.command} />}
      </div>}
      {tool.commandTruncated && <small>命令过长，已截短</small>}
      {tool.output ? <Output text={tool.output} tail={tool.outputTail} omitted={tool.omitted} truncated={tool.truncated} />
        : <small>{running ? '运行中…' : tool.status === 'denied' ? '未执行' : tool.status === 'error' ? '执行失败'
          : tool.status === 'unknown' ? '未收到结果' : tool.exitCode != null ? '已完成 · 退出码 ' + tool.exitCode : '已完成'}</small>}
      {tool.truncated && <small>内容过长，已截短</small>}
    </div>}
  </div>
}

export function Tools({ tools, cwd, seq, terms }: { tools: Tool[], cwd?: string, seq?: number, terms?: string[] }) {
  const [open, setOpen] = useExpansion('group', terms)
  function call(tool: Tool, i: number) {
    return <Part key={i} index={i}><Call tool={tool} cwd={cwd} reveal={seq === tool.seq ? terms : undefined} /></Part>
  }
  const issues = tools.filter(t => t.status && t.status !== 'ok').length
  const running = tools.some(t => !t.status)
  if (tools.length === 1) return <div className="tools">{call(tools[0], 0)}</div>
  return <div className="tools">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} /><span>{summary(tools)}</span>
      {issues > 0 && <b>{issues} 项未完成</b>}
      {running && <small>运行中</small>}
    </button>
    {open && <div className="tool-list">{tools.map(call)}</div>}
  </div>
}

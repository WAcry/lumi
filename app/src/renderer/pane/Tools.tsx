import { useState } from 'react'
import { ChevronRight, FileDiff, FileMinus, FilePlus, Terminal } from 'lucide-react'
import type { FileChange, Tool } from '../threadStore'
import { CopyButton } from './Content'

function compactPath(path: string, cwd?: string) {
  const dir = cwd?.replace(/[\\/]+$/, '')
  return dir && path.startsWith(dir) && /[\\/]/.test(path[dir.length] ?? '') ? path.slice(dir.length + 1) : path
}

// Keep both the beginning and end visible. For command logs the exception
// and the process exit message are often at opposite ends.
function Output({ text, tail, omitted, diff }: { text: string, tail?: string, omitted?: number, diff?: boolean }) {
  const [open, setOpen] = useState(false)
  const gap = omitted ? '\n⋯ 已省略 ' + Math.ceil(omitted / 1024) + ' KiB ⋯\n' : ''
  const full = text + gap + (tail ?? '')
  const lines = full.replace(/\r?\n$/, '').split('\n')
  const large = lines.length > 16 || full.length > 2200
  const folded = large && !open
  const head = !folded ? full : lines.length > 16 ? lines.slice(0, 7).join('\n').slice(0, 1100) : full.slice(0, 1100)
  const end = lines.length > 16 ? lines.slice(-5).join('\n').slice(-700) : full.slice(-700)
  const render = (code: string) => !diff ? code : code.replace(/\r?\n$/, '').split('\n').map((line, i) =>
    <span key={i} data-prefix={line[0]}>{line}{'\n'}</span>)
  return <div className="tool-output">
    <pre tabIndex={0}>{render(head)}{folded && <>
      <button className="output-gap" onClick={() => setOpen(true)}>
        展开{lines.length > 16 ? '更多 · ' + lines.length + ' 行' : '完整预览'}{omitted ? ' · 已截短' : ''}
      </button>
      {render(end)}
    </>}</pre>
    {open && <button className="output-less" onClick={() => setOpen(false)}>收起</button>}
    <CopyButton label={diff ? '复制改动' : '复制输出'} text={full} />
  </div>
}

export function Diff({ code, change, cwd }: { code: string, change?: FileChange, cwd?: string }) {
  const [open, setOpen] = useState(false)
  const path = change?.path || code.match(/^\+\+\+ (?:b\/)?([^\t\n]+)/m)?.[1] || '文件变更'
  const file = compactPath(path, cwd) + (change?.moveTo ? ' → ' + compactPath(change.moveTo, cwd) : '')
  const added = change?.added ?? (code.match(/^\+(?!\+\+ )/gm)?.length ?? 0)
  const removed = change?.removed ?? (code.match(/^-(?!-- )/gm)?.length ?? 0)
  const Icon = change?.kind === 'add' ? FilePlus : change?.kind === 'delete' ? FileMinus : FileDiff
  const action = change?.kind === 'add' ? '新增' : change?.kind === 'delete' ? '删除' : change?.moveTo ? '移动' : '修改'
  return <div className="diff">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)} title={path}>
      <ChevronRight size={13} /><Icon size={14} />{action}<span><bdi>{file}</bdi></span>
      {(added > 0 || removed > 0) && <><b>+{added}</b><b>−{removed}</b></>}
    </button>
    {open && <>
      {code && <Output text={code} diff />}
      {change?.truncated ? <small>改动较大，预览已截短</small>
        : !code && <small>{change?.moveTo ? '文件已移动' : '操作已完成，未返回差异内容'}</small>}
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

function Call({ tool, cwd }: { tool: Tool, cwd?: string }) {
  const [open, setOpen] = useState(false)
  if (tool.changes?.length) return <>{tool.changes.map((file, i) =>
    <Diff key={i} change={file} code={file.diff ?? ''} cwd={cwd} />)}
    {tool.truncated && <small>部分文件改动未显示</small>}</>
  const running = !tool.status
  const title = tool.command ? commandPreview(tool.command) : tool.title || tool.name
  const canExpand = !!(tool.output || tool.command || tool.title)
  return <div className="tool">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)} disabled={!canExpand} title={title}>
      <ChevronRight size={13} />{shell(tool.name) && <Terminal size={14} />}
      <span><bdi>{title}</bdi></span>
      {running && <small>运行中</small>}
      {tool.status === 'error' && <b>出错{tool.exitCode != null && ' · ' + tool.exitCode}</b>}
      {tool.status === 'denied' && <b>已拒绝</b>}
    </button>
    {open && <div className="tool-details">
      {tool.command && <div className="tool-command"><code>{tool.command}</code><CopyButton label="复制命令" text={tool.command} /></div>}
      {tool.output ? <Output text={tool.output} tail={tool.outputTail} omitted={tool.omitted} />
        : <small>{running ? '运行中…' : tool.status === 'denied' ? '未执行' : tool.status === 'error' ? '执行失败'
          : tool.exitCode != null ? '已完成 · 退出码 ' + tool.exitCode : '已完成'}</small>}
      {tool.truncated && <small>内容过长，已截短</small>}
    </div>}
  </div>
}

export function Tools({ tools, cwd }: { tools: Tool[], cwd?: string }) {
  const [open, setOpen] = useState(false)
  const issues = tools.filter(t => t.status === 'error' || t.status === 'denied').length
  const running = tools.some(t => !t.status)
  if (tools.length === 1) return <div className="tools"><Call tool={tools[0]} cwd={cwd} /></div>
  return <div className="tools">
    <button className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} /><span>{summary(tools)}</span>
      {issues > 0 && <b>{issues} 项未完成</b>}
      {running && <small>运行中</small>}
    </button>
    {open && <div className="tool-list">{tools.map((tool, i) => <Call key={i} tool={tool} cwd={cwd} />)}</div>}
  </div>
}

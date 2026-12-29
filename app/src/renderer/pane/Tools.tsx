import { useState } from 'react'
import { ChevronRight, FileDiff } from 'lucide-react'
import type { Tool } from '../threadStore'

export function Diff({ code, title }: { code: string, title?: string }) {
  const [open, setOpen] = useState(false)
  const lines = code.trimEnd().split('\n')
  const file = code.match(/^\+\+\+ (?:b\/)?([^\t\n]+)/m)?.[1] ?? title?.replace(/^\w+: /, '') ?? '文件变更'
  const added = lines.filter(x => x.startsWith('+') && !x.startsWith('+++ ')).length
  const removed = lines.filter(x => x.startsWith('-') && !x.startsWith('--- ')).length
  return <div className="diff">
    <button aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} /><FileDiff size={14} /><span>{file}</span>
      <b>+{added}</b><b>−{removed}</b>
    </button>
    {open && <pre>{lines.map((line, i) => <span key={i} data-prefix={line[0]}>{line + '\n'}</span>)}</pre>}
  </div>
}

function summary(tools: Tool[]) {
  let commands = 0, reads = 0, edits = 0
  for (const { name } of tools) {
    if (['Bash', 'PowerShell', 'commandExecution'].includes(name)) commands++
    if (['Read', 'imageView'].includes(name)) reads++
    if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'fileChange'].includes(name)) edits++
  }
  const other = tools.length - commands - reads - edits
  return [
    commands && '运行了 ' + commands + ' 个命令',
    reads && '读了 ' + reads + ' 个文件',
    edits && '编辑了 ' + edits + ' 个文件',
    other && '调用了 ' + other + ' 次工具',
  ].filter(Boolean).join('，')
}

function Call({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false)
  return <div className="tool">
    <button aria-expanded={open} onClick={() => setOpen(!open)} title={tool.title}>
      <ChevronRight size={14} /><span>{tool.title || tool.name}</span>
      {tool.status === 'error' && <b>出错</b>}
      {tool.status === 'denied' && <b>已拒绝</b>}
    </button>
    {open && <pre>{tool.output || (tool.status ? '没有输出' : '运行中…')}</pre>}
  </div>
}

export function Tools({ tools }: { tools: Tool[] }) {
  const [open, setOpen] = useState(false)
  return <div className="tools">
    <button aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} />{summary(tools)}
    </button>
    {open && tools.map((tool, i) => <Call key={i} tool={tool} />)}
  </div>
}

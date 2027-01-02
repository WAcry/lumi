import { useId, useRef, useState } from 'react'
import { Minimize2 } from 'lucide-react'
import type { Summary } from '../../shared/messages'
import type { MachineIndex } from '../../shared/sidebar'
import type { IndexStore } from '../indexStore'
import type { Usage } from '../threadStore'

const number = (n: number) => n.toLocaleString('zh-CN')
const percent = (part: number, total: number) =>
  (part / total * 100).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%'

export function ContextUsage({ thread, usage, store, index }: {
  thread: Summary, usage?: Usage, store: IndexStore, index: MachineIndex
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState(false)
  const used = usage?.contextTokens ?? 0
  const max = usage?.contextWindow
  const last = usage?.last
  const label = used ? '上下文 · ' + number(used) + (max ? ' / ' + number(max) : '') + ' tokens' : '尚无上下文用量'
  const fraction = max ? Math.min(100, used / max * 100) : 0
  const machine = index.connection.machine?.id
  const busy = thread.state !== 'idle' || !!thread.inbox?.length
  async function compact() {
    if (!machine || pending || busy) return
    setPending(true)
    try {
      await store.bridge.command(index.host, 'thread.compact', { thread: thread.id, turn: thread.turn }, { machine })
      panel.current?.hidePopover()
    } catch (error) {
      window.dispatchEvent(new CustomEvent('lumi-error', { detail: (error as Error).message }))
    } finally { setPending(false) }
  }
  return <>
    <button className="usage" title={label} aria-label="上下文用量" popoverTarget={id} data-high={fraction >= 85}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.75" />
        {fraction > 0 && <circle cx="8" cy="8" r="5.75" pathLength="100" strokeDasharray={Math.max(4, fraction) + ' 100'} />}
      </svg>
    </button>
    <div popover="auto" ref={panel} className="usage-panel" id={id} role="dialog" aria-label="上下文详情">
      <header>上下文{max && !!used ? <b>{percent(used, max)}</b> : null}</header>
      <div>{used ? number(used) + (max ? ' / ' + number(max) : '') + ' tokens' : '暂无用量数据'}</div>
      {last && <dl>
        <dt>最近一次输入</dt><dd>{number(last.input)}</dd>
        <dt className="sub">缓存读取</dt><dd>{number(last.cached)}</dd>
        {last.cacheWrite != null && <><dt className="sub">缓存写入</dt><dd>{number(last.cacheWrite)}</dd></>}
        {last.input > 0 && <><dt className="sub">缓存命中率</dt><dd>{percent(last.cached, last.input)}</dd></>}
        <dt>输出</dt><dd>{number(last.output)}</dd>
        {last.reasoning != null && <><dt className="sub">其中推理</dt><dd>{number(last.reasoning)}</dd></>}
      </dl>}
      {!thread.nativeAgent && !!thread.turn && <button disabled={pending || busy || index.connection.state !== 'online'}
        title={busy ? '当前任务结束后可压缩' : '保留摘要，为后续对话腾出空间'} onClick={compact}>
        <Minimize2 size={14} />{pending ? '提交中…' : '压缩上下文'}
      </button>}
    </div>
  </>
}

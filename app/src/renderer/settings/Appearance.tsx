import { Check, Minus, Plus, RotateCcw } from 'lucide-react'
import { defaultType, densities, frames, typeRange, type Frame, type Typography, type ZoomStep, nextZoom } from '../../shared/appearance'
import type { IndexStore } from '../indexStore'
import { Row, Segments, useActions } from './controls'
import { FontPicker } from './FontPicker'
import './appearance.css'

function Frames({ value, change }: { value: Frame, change(value: Frame): void }) {
  const choices = Object.keys(frames) as Frame[]
  return <div className="frame-choices" role="radiogroup" aria-label="窗口配色">
    {choices.map((id, i) => {
      const [label, from, to] = frames[id]
      return <button key={id} role="radio" aria-checked={value === id} aria-label={label}
        title={label} tabIndex={value === id ? 0 : -1} onClick={() => change(id)}
        onKeyDown={e => {
          if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
          e.preventDefault()
          const next = (i + (e.key === 'ArrowLeft' ? -1 : 1) + choices.length) % choices.length
          const target = e.currentTarget.parentElement!.children[next] as HTMLButtonElement
          target.focus()
          target.click()
        }}>
        <span style={{ background: 'linear-gradient(150deg,' + from + ',' + to + ')' }}>
          {value === id && <Check size={14} strokeWidth={2.6} />}
        </span>
        {id === 'instance' && label}
      </button>
    })}
  </div>
}

function FontSize({ label, field, value, auto, change }: {
  label: string, field: 'bodySize' | 'codeSize', value: number, auto?: number, change(value: number): void
}) {
  const [min, max] = typeRange[field]
  const sizes = Array.from({ length: 2 * (max - min) + 1 }, (_, i) => min + .5 * i)
  return <select aria-label={label} className="font-size" value={value} onChange={e => change(Number(e.target.value))}>
    {auto && <option value={0}>{auto} px · 自动</option>}
    {sizes.map(size => <option key={size} value={size}>{size} px</option>)}
  </select>
}

export function Appearance({ store, mac }: { store: IndexStore, mac: boolean }) {
  const { errors, run } = useActions()
  const { theme, frame, density, tabs, zoom, typography: type } = store.getPreferences()
  const auto = densities[density]
  const adjust = (zoomBy: ZoomStep) => run('zoom', () => store.change({ zoomBy }))
  function set(typography: Partial<Typography>) {
    void run('typography', () => store.change({ typography }))
  }
  return <div className="appearance">
    <div className="settings-card">
      <Row label="主题" error={errors.theme}>
        <Segments label="主题" options={{ system: '跟随系统', light: '浅色', dark: '深色' }} value={theme}
          change={theme => run('theme', () => store.change({ theme }))} />
      </Row>
      <Row label="窗口配色" error={errors.frame}>
        <Frames value={frame} change={frame => run('frame', () => store.change({ frame }))} />
      </Row>
      <Row label="界面缩放" error={errors.zoom}>
        <small>{mac ? '⌘' : 'Ctrl'} + 滚轮</small>
        <div className="zoom-stepper">
          <button aria-label="缩小" disabled={zoom === nextZoom(zoom, -1)} onClick={() => adjust(-1)}><Minus size={14} /></button>
          <button aria-label="还原缩放" title="还原为 100%" onClick={() => adjust(0)}>{zoom}%</button>
          <button aria-label="放大" disabled={zoom === nextZoom(zoom, 1)} onClick={() => adjust(1)}><Plus size={14} /></button>
        </div>
      </Row>
      <Row label="密度" error={errors.density}>
        <Segments label="密度" options={{ compact: '紧凑', default: '标准', comfortable: '宽松' }} value={density}
          change={density => run('density', () => store.change({ density }))} />
      </Row>
      <Row label="打开会话" description="点击侧栏里的会话时" error={errors.tabs}>
        <Segments label="打开会话" options={{ replace: '替换当前会话', tab: '新标签页' }} value={tabs ? 'tab' : 'replace'}
          change={value => run('tabs', () => store.change({ tabs: value === 'tab' }))} />
      </Row>
    </div>
    <h3>字体与排版
      <button className="flat" aria-label="恢复字体与排版" onClick={() => set(defaultType)}>
        <RotateCcw size={13} />还原
      </button>
    </h3>
    <div className="settings-card typography">
      <div className="font-preview">
        <div>这次改动涉及 12 个文件。<br />我会先检查布局，再验证缩放和换行。</div>
        <code><span>const</span> minWidth = panel.width <span>??</span> 1_024</code>
      </div>
      <Row label="界面字体">
        <FontPicker label="界面字体" value={type.ui} placeholder="系统字体" change={ui => set({ ui })} />
      </Row>
      <Row label="正文字体">
        <FontPicker label="正文字体" value={type.body} placeholder="跟随界面" change={body => set({ body })} />
        <FontSize label="正文字号" field="bodySize" value={type.bodySize} auto={auto.bodySize} change={bodySize => set({ bodySize })} />
      </Row>
      <Row label="等宽字体">
        <FontPicker label="等宽字体" value={type.mono} mono placeholder="系统等宽" change={mono => set({ mono })} />
        <FontSize label="代码字号" field="codeSize" value={type.codeSize} change={codeSize => set({ codeSize })} />
      </Row>
      <Row label="正文行距">
        <select aria-label="正文行距" value={type.lineHeight} onChange={e => set({ lineHeight: Number(e.target.value) })}>
          <option value={0}>{auto.lineHeight} · 自动</option>
          {[1.25, 1.4, 1.5, 1.55, 1.65, 1.75, 1.85, 2, 2.2].map(size => <option key={size}>{size}</option>)}
        </select>
      </Row>
      <Row label="代码、文件差异和输出自动换行">
        <button role="switch" aria-label="自动换行" aria-checked={type.wrap} onClick={() => set({ wrap: !type.wrap })} />
      </Row>
    </div>
    {errors.typography && <small role="alert">{errors.typography}</small>}
  </div>
}

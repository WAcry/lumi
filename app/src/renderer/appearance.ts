import { useMemo } from 'react'
import { densities, fontNames, frames, type Frame } from '../shared/appearance'
import type { Preferences } from '../shared/messages'

export type ReadingOptions = Pick<Preferences, 'density' | 'typography' | 'zoom'>

// Preferences arrive as a fresh IPC snapshot. Changing a machine or a
// window color shouldn't invalidate the virtualized transcript's heights.
export function useReading({ density, typography, zoom }: Preferences): ReadingOptions {
  const { ui, body, mono, bodySize, codeSize, lineHeight, wrap } = typography
  return useMemo(() => ({ density, zoom, typography: { ui, body, mono, bodySize, codeSize, lineHeight, wrap } }),
    [density, zoom, ui, body, mono, bodySize, codeSize, lineHeight, wrap])
}

export function family(names: string, fallback: string) {
  return [...fontNames(names).map(name => JSON.stringify(name)), fallback].join(', ')
}

export function frameStyle(frame: Frame, { density, typography: type }: ReadingOptions) {
  const [, from, to] = frames[frame]
  return {
    '--frame-top': from,
    '--frame-bottom': to,
    '--ui-font': family(type.ui, 'var(--system-ui)'),
    '--body-font': family(type.body, 'var(--ui-font)'),
    '--mono': family(type.mono, 'var(--system-mono)'),
    '--body-text': (type.bodySize || densities[density].bodySize) + 'px',
    '--leading': type.lineHeight || densities[density].lineHeight,
    '--code-text': type.codeSize + 'px',
    '--block-space': type.wrap ? 'pre-wrap' : 'pre',
  }
}

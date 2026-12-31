export const frames = {
  rose: ['浅粉', '#df9eba', '#ac9edf'],
  iris: ['藤紫', '#c586f0', '#747ce5'],
  sky: ['蓝色', '#74c0f2', '#7d98ec'],
  mint: ['青色', '#74cea1', '#50aeba'],
  peach: ['杏色', '#f1b667', '#e99093'],
  slate: ['灰色', '#b0b4c1', '#93a0b4'],
  instance: ['跟随实例', 'var(--accent)', 'var(--accent)'],
} as const
export type Frame = keyof typeof frames

export const zoomLevels = [75, 80, 90, 100, 110, 120, 130, 140, 150, 160, 175]
export type ZoomStep = -1 | 0 | 1

export function nextZoom(zoom: number, step: ZoomStep) {
  return step ? zoomLevels[zoomLevels.indexOf(zoom) + step] ?? zoom : 100
}

export const defaultType = {
  ui: '', body: '', mono: '',
  bodySize: 0, lineHeight: 0, // Follow the chosen density until explicitly set.
  codeSize: 12.5,
  wrap: true,
}
export type Typography = typeof defaultType

export const densities = {
  compact: { row: 28, bodySize: 14, lineHeight: 1.55, turn: 40, user: 46, record: 56 },
  default: { row: 32, bodySize: 14.5, lineHeight: 1.65, turn: 48, user: 56, record: 64 },
  comfortable: { row: 36, bodySize: 15, lineHeight: 1.75, turn: 56, user: 66, record: 72 },
}

export const typeRange = { bodySize: [12, 24], codeSize: [10, 22], lineHeight: [1.25, 2.2] } as const

// Each name is a literal family. Retain a list so a Latin typeface can
// be paired with a second choice for Chinese, including on other machines.
export function fontNames(input: string) {
  return input.split(/[,，]/).map(name => name.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean)
}

export function typography(value: Partial<Typography> = {}): Typography {
  const result = { ...defaultType }
  for (const key of ['ui', 'body', 'mono'] as const) {
    const name = value[key]
    if (typeof name === 'string' && name.length <= 320 && !/[\u0000-\u001f\u007f]/.test(name)) {
      result[key] = fontNames(name).join(', ')
    }
  }
  for (const key of ['bodySize', 'codeSize', 'lineHeight'] as const) {
    const n = value[key]
    const [min, max] = typeRange[key]
    if (typeof n === 'number' && n >= min && n <= max) result[key] = n
  }
  if (typeof value.wrap === 'boolean') result.wrap = value.wrap
  return result
}

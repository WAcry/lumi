import { useSyncExternalStore } from 'react'
import { splitWidth } from './layout'

const wide = window.matchMedia('(min-width: ' + splitWidth + 'px)')
function subscribe(change: () => void) {
  wide.addEventListener('change', change)
  return () => wide.removeEventListener('change', change)
}

export function useSplitLabel() {
  return useSyncExternalStore(subscribe, () => wide.matches)
    ? { title: '并排打开', short: '并排' }
    : { title: '在新窗格打开', short: '另开' }
}

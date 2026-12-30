import * as cm from '@codemirror/commands'

// Command actions and the settings reference share the same labels and keys.
export const commandKeys = {
  新建线程: 'N', 切换侧边栏: 'S', 设置: ',', 关闭窗格: 'W', 在右边分屏: '\\',
  聚焦左窗格: 'Alt+←', 聚焦右窗格: 'Alt+→', 在当前线程中搜索: 'F', 打断当前回合: '.',
  切换到终端视图: 'Ctrl+`', 切换到对话视图: 'Ctrl+`',
}

export function commandKey(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey'>, mac: boolean) {
  const { key, code, ctrlKey, metaKey, altKey } = event
  if (ctrlKey && !metaKey && !altKey && (code === 'Backquote' || key === '`')) return 'Ctrl+`'
  if (!(mac ? metaKey && !ctrlKey : ctrlKey && !metaKey)) return
  const k = altKey ? key === 'ArrowLeft' ? 'Alt+←' : key === 'ArrowRight' ? 'Alt+→' : '' : key.toUpperCase()
  if (Object.values(commandKeys).includes(k)) return k
}

export const shortcuts = {
  全局: [
    ['搜索或新建…', 'Mod+K'], ['新建线程'], ['切换侧边栏'], ['设置'],
    ['最近线程', 'Ctrl+Tab', 'Ctrl+Shift+Tab'],
    ['选择命令或线程', '↑', '↓'], ['执行或打开', 'Enter'], ['在右边打开', 'Mod+Enter'],
    ['填入新建线程', 'Tab'], ['取消', 'Esc'],
    ['折叠或展开线程', '←', '→'], ['首行或末行', 'Home', 'End'], ['归档', 'Delete'],
  ],
  窗格: [
    ['在右边分屏'], ['关闭窗格'], ['聚焦左窗格'], ['聚焦右窗格'],
    ['聚焦第 1–8 个窗格', 'Mod+1–8'], ['聚焦最后一个窗格', 'Mod+9'],
    ['切换到终端视图'], ['切换到对话视图'],
  ],
  输入框: [
    ['发送', 'Enter'], ['换行', 'Shift+Enter'], ['选择候选项', '↑', '↓'],
    ['插入候选项', 'Enter', 'Tab'], ['关闭菜单', 'Esc'],
    ['复制', 'Mod+C'], ['剪切', 'Mod+X'], ['粘贴', 'Mod+V'],
  ],
  对话: [
    ['在当前线程中搜索'], ['打断当前回合'], ['向上阅读', '↑', 'PageUp', 'Home'], ['回到最新消息', 'End'],
  ],
}

export function formatKey(key: string, mac: boolean) {
  return key.replace('Mod+', mac ? '⌘' : 'Ctrl+')
}

export function actionKey(name: string, mac: boolean) {
  const key = commandKeys[name as keyof typeof commandKeys]
  return key && formatKey(key.startsWith('Ctrl+') ? key : 'Mod+' + key, mac)
}

// Use the actual keymaps mounted by the composer. Its capture handler
// owns Enter/Shift+Enter, which are listed above.
export function editorShortcuts(mac: boolean, linux: boolean) {
  const bindings = [...cm.historyKeymap, ...cm.standardKeymap]
  const groups: [string, ...NonNullable<(typeof bindings)[number]['run']>[]][] = [
    ['撤销', cm.undo], ['重做', cm.redo], ['撤销选择', cm.undoSelection], ['重做选择', cm.redoSelection],
    ['全选', cm.selectAll], ['左右移动', cm.cursorCharLeft, cm.cursorCharRight],
    ['上下移动', cm.cursorLineUp, cm.cursorLineDown], ['按词移动', cm.cursorGroupLeft, cm.cursorGroupRight],
    ['移动到行首或行尾', cm.cursorLineBoundaryLeft, cm.cursorLineBoundaryRight, cm.cursorLineBoundaryBackward,
      cm.cursorLineBoundaryForward, cm.cursorLineStart, cm.cursorLineEnd],
    ['移动到开头或末尾', cm.cursorDocStart, cm.cursorDocEnd], ['翻页', cm.cursorPageUp, cm.cursorPageDown],
    ['删除字符', cm.deleteCharBackward, cm.deleteCharForward], ['按词删除', cm.deleteGroupBackward, cm.deleteGroupForward],
    ['删除到行首或行尾', cm.deleteLineBoundaryBackward, cm.deleteLineBoundaryForward, cm.deleteToLineEnd],
    ['拆分行', cm.splitLine], ['交换字符', cm.transposeChars],
  ]
  const arrows: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }
  const rows: string[][] = []
  for (const [name, ...commands] of groups) {
    const keys: string[] = [], selections: string[] = []
    for (const binding of bindings) {
      if (!binding.run || !commands.includes(binding.run)) continue
      const key = (mac ? binding.mac : linux ? binding.linux : binding.win) ?? binding.key
      if (!key) continue
      const label = key.replace('Cmd-', 'Mod-').split('-').map(k => arrows[k] ?? (k.length === 1 ? k.toUpperCase() : k)).join('+')
      keys.push(label)
      if (binding.shift) selections.push('Shift+' + label)
    }
    if (keys.length) rows.push([name, ...keys])
    if (selections.length) rows.push([name + '并选择', ...selections])
  }
  return rows
}

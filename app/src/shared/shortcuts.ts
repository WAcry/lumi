// Chat actions share their bindings with the command bar and the settings page.
export const commandKeys = {
  新建会话: 'N', 切换侧边栏: 'B', 设置: ',', 关闭窗格: 'W', 并排打开: '\\', 下一个等你处理: 'J',
  聚焦左窗格: 'Alt+←', 聚焦右窗格: 'Alt+→', 在当前会话中搜索: 'F', 打断当前回合: '.',
  聚焦输入框: 'L', 切换模型: 'Shift+M', 切换推理强度: 'Shift+E', 切换权限: 'Shift+P',
  新建侧聊: 'Shift+L', 选择工作目录: 'Shift+D', 切换画中画: 'Shift+O', 缩起或张开画中画: 'Shift+H', 移到桌面: 'O', '收回 Lumi': 'O',
  新标签页: 'T', 上一个标签页: 'PageUp', 下一个标签页: 'PageDown',
}

export function commandKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, mac: boolean) {
  const { key, ctrlKey, metaKey, altKey, shiftKey } = event
  if (!(mac ? metaKey && !ctrlKey : ctrlKey && !metaKey)) return
  const base = key === 'ArrowLeft' ? '←' : key === 'ArrowRight' ? '→' : key
  const k = (altKey ? 'Alt+' : '') + (shiftKey ? 'Shift+' : '') + base
  return Object.values(commandKeys).find(key => key.toLowerCase() === k.toLowerCase())
}

export const shortcuts = {
  输入框: [
    ['聚焦输入框'], ['切换模型'], ['切换推理强度'], ['切换权限'], ['选择工作目录'],
    ['发送', 'Enter'], ['换行', 'Shift+Enter'], ['插入候选项', 'Tab'],
  ],
  对话: [
    ['搜索或新建…', 'Mod+K'], ['下一个等你处理'], ['新建会话'], ['新建侧聊'], ['在当前会话中搜索'], ['改名', 'F2'],
    ['最近会话', 'Ctrl+Tab', 'Ctrl+Shift+Tab'], ['打断当前回合'], ['回到最新消息', 'End'],
  ],
  会话列表: [
    ['预览', '空格'], ['并排打开', 'Mod+Enter'], ['画中画', 'Shift+Enter'], ['会话操作', 'Shift+F10'],
    ['搞定空闲会话', 'Delete'], ['撤销整理', 'Mod+Z'],
  ],
  地图: [
    ['折叠或展开', '空格'], ['回到当前会话', 'Home'], ['缩放地图', 'Mod+滚轮'],
  ],
  缩放: [
    ['缩放界面', 'Mod+滚轮'], ['放大', 'Mod++'], ['缩小', 'Mod+-'], ['还原缩放', 'Mod+0'],
  ],
  工作区: [
    ['并排打开'], ['关闭窗格'], ['聚焦左窗格'], ['聚焦右窗格'],
    ['聚焦第 1–8 个窗格', 'Mod+1–8'], ['聚焦最后一个窗格', 'Mod+9'], ['切换画中画'], ['移到桌面'], ['缩起或张开画中画'],
    ['新标签页'], ['上一个标签页'], ['下一个标签页'], ['切换侧边栏'], ['设置'],
  ],
}

export function formatKey(key: string, mac: boolean) {
  return key.replace('Mod+', mac ? '⌘' : 'Ctrl+')
}

export function actionKey(name: string, mac: boolean) {
  const key = commandKeys[name as keyof typeof commandKeys]
  return key && formatKey('Mod+' + key, mac)
}

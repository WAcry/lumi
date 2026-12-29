# Lumi 阶段 1 · 虚拟列表实测

2026-12-29 · [界面背景](../harness-design.md#11-界面) · [基准代码](probes/virtual-lists/main.tsx) · [三轮数据](probes/virtual-lists/results.json)

**推荐对话和侧边栏共用 `@tanstack/react-virtual`。横向四栏用原生滚动条带，每栏独立挂载对话列表。** 最有区分力的是用户上翻之后能否继续读同一段、上方内容变高时锚点会不会动。五个候选都能以约 60 Hz 显示合成流，单凭帧时间分不出胜负。Virtua 是体积优先时的备选。1 MiB 偶发快照先在主线程解析，保留将解码和合并一起移到 Worker 的边界。

**关键配置是 `scrollEndThreshold: 0`。** 五方对照用 1 px。单独补测发现连 1 px 也能吞掉一次小幅上翻。下文把对照和最终推荐配置的数据分开列出。

## A · 20,000 条变高对话

### 流式输出与阅读位置

每轮单栏写入 90 次，每次增加 20 px。表中帧间隔为 ms，长任务为三轮总数，堆为 GC 后 MiB。其余五列为**应用层校正前**同一记录顶部相对视口的最大绝对位移，单位 CSS px。0 最好。

| 方案 | p50 / p95 | 长任务 | JS 堆 | 前插 200 | 工具展开 | 图片加载 | 改宽 | 上翻后续写 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| TanStack | 16.7 / 17.8 | 0 | 5.75 | 0 | 0 | 0 | 0 | 0 |
| Virtua | 16.7 / 17.8 | 0 | 5.98 | 0 | 0 | 0.25 | 0 | 0 |
| Legend | 16.7 / 18.1 | 0 | 8.20 | 0.25 | 0 | 0 | 40 | 0 |
| Virtuoso | 16.6 / 18.0 | 0 | 5.95 | 84 | 400 | 432.25 | 480 | 260 |
| CSS 窗口 | 16.6 / 17.9 | 0 | 5.92 | 0 | 0 | 0.25 | 0 | 0 |

- 前插前设 `scrollTop = 150`，记录顶部穿过视口的行，再从 20,000 条增至 20,200 条。展开和延迟赋图都在首个可见行的上一行进行。改宽把 820 px 连续 12 帧拖到 460 px，随后再观察 12 帧。以上四项的跨轮峰值和最终最大绝对值一致，未发现锚点消失。对超差项再做 ID 校正，残差均不超过 0.25 px，但已经出现的位移仍会干扰阅读。
- 贴底时五组最终都显示第 90 次提交。Virtuoso 单栏累计有 14 个采样点距底超过 1 px，最大 20.25 px。其余四组无超差采样。流式阶段没有中线空白样本。
- 通过 Playwright 在输出中向上滚动 36 px，保留滚轮后前三帧的底部距离，再跟踪 13 次续写共 260 px。Virtuoso 有两轮正文随输出又移动了 260 px，离底仍为 36 px。**只看是否回到绝对底部会漏掉这种问题。** Virtua 三轮的初期底距都从 56 缩到 20 px，随后锚点稳定。回滚到底后再增长，五组最终误差均 ≤0.5 px。

### 1 px 上翻的单独回归

[补测](probes/virtual-lists/edges.json) 先贴底增加 45 行，再用真实滚轮上翻 1 px，停 5 帧，继续同一条消息 13 次。TanStack 阈值为 1 时，三轮底距都从 1 保持在 1，正文移动 260 px。改成 0 后底距从 1 增至 261，正文移动 **0 px**。两组再次滚到底后都能继续贴底。这说明应把“测量容许误差”和“继续跟随的判定阈值”分开。

再以 [0 阈值完整复测三轮](probes/virtual-lists/strict.json)。单栏 p50/p95 为 16.7/18.0 ms，四栏为 16.7/17.9 ms，均无长任务和离底超差。五项锚点偏移均为 0 px。21 次跳转全部命中，已加载与新页的中位耗时均为 19.7 ms，最大误差 0.125 px。卸载回来的位置残差为 0 px，恢复中位耗时 50.3 ms。

### 从事件引用跳到记录

同一列表内跳 4 个远位置，含 3000 px 代码行。另取 3 个未加载位置，每次从内存切出目标前后各 100 条，重挂一页再定位。两组均覆盖顶对齐和居中。耗时含切页、React 提交和定位，不含 lumid、网络或磁盘。连续观察 15 帧，最后至少 3 帧误差在 ±1 px 内算命中。耗时取最后一次超差后首个稳定样本的中位数。最大误差取末帧，空白按帧累计。

| 方案 | 已加载命中 · ms | 新页命中 · ms | 最大误差 px，已加载 / 新页 | 新页中线空白 |
|---|---:|---:|---:|---:|
| TanStack | 12/12 · 20.1 | 9/9 · 19.7 | 0 / 0.125 | 0 |
| Virtua | 12/12 · 21.1 | 9/9 · 18.0 | 0.25 / 0.25 | 0 |
| Legend | 12/12 · 20.55 | 9/9 · 17.2 | 0.25 / 0.5 | 0 |
| Virtuoso | 12/12 · 66.2 | 9/9 · 67.8 | 0.25 / 0.25 | 9 |
| CSS 单次定位 | 0/12 · — | 0/9 · — | 295.75 / 75.75 | 0 |
| CSS 逐帧校正补测 | 12/12 · 50.15 | 9/9 · 33.2 | 0.25 / 0.375 | 0 |

CSS 跳到未布局的内容时，预估高度与真实高度有差。主测先等满 15 帧才纠错，数据里的约 267 ms 包含这个人为等待。为公平起见，最后一行另测从首帧就按目标矩形纠偏。这样的 CSS 窗口可用于只读小历史。它要自己维护页边界、回收、定位和过渡，滚动条也只反映当前两页。对于 Lumi 的任意历史跳转，没有省掉足够的工作。

**取舍。** TanStack 同时通过了前插、展开、延迟加载、改宽和远跳，且无需在每次 ResizeObserver 回调里手动贴底。Virtua 仅 4,066 字节，定位表现接近，但要自行组合 `shift`、增长跟随和用户意图，早期底距回缩值得警惕。Legend 有现成的聊天配置，拖窄偏了 40 px，包也最大。开源 Virtuoso 最终能定位，动态高度和流式期间的位移、切页时的空白样本使它不适合本次首选。

## B · 原生横向条带，四个独立实例

四栏同时写入，合计约 120 次/秒。下表的“超差”累计三轮每帧每栏实际尾行距底大于 1 px 的次数。回收测试在流式采样结束后把条带从可容纳四栏收窄到 840 px，向右滚动 840 px，卸载完全离屏的两栏，再滚回重挂。抽查第一栏读历史时首个可见 ID 和行内偏移。恢复时间从重新挂载到同一 ID 稳定在 ±1 px 内，包含等待两帧再校正的成本。

| 每栏使用 | p50 / p95 ms | 长任务 | 超差 | JS 堆 MiB | DOM 节点 | 恢复 ms | 最大残差 px |
|---|---:|---:|---:|---:|---:|---:|---:|
| TanStack | 16.7 / 17.9 | 0 | 0 | 17.90 | 208 | 49.9 | 0 |
| Virtua | 16.7 / 18.1 | 0 | 0 | 18.92 | 48 | 66.9 | 0.5 |
| Legend | 16.6 / 18.1 | 0 | 0 | 24.81 | 496 | 67.5 | 0.375 |
| Virtuoso | 16.6 / 18.2 | 0 | 164 | 18.36 | 52 | 67.6 | 0 |
| CSS 窗口 | 16.7 / 17.9 | 0 | 0 | 19.19 | 12,532 | 63.3 | 0.25 |

四列都达到第 90 次提交，最终没有超差。CSS 四栏三轮都在开始前需要额外滚到底部。CSS 保存的是首次定位后实际可见的 8211，其他组是 8213，恢复误差衡量返回原阅读点的能力，首次跳转另见 A。数据与订阅对象还在内存中，实测卸载的是列内 React 树。没有测量离屏期间后台积压事件的追赶。

**取舍。** 四栏不需要横向虚拟器。选择 TanStack 可沿用 A 的行为，四栏堆和校正恢复时间也较小。Virtua 节点更少，适合作为备选。Legend 在本机四栏占用多约 7 MiB JS 堆。Virtuoso 存在短暂跟随落后。CSS 保留约 1,600 行的组件和子树，DOM 数量明显更大，浏览器跳过部分布局并不会卸载它们。

## C · 固定 28 px 的扁平树

200 组，每组 1 个父项与 99 个子项，共 20,000 行。Playwright 用 End 跳到 19999，Home 返回，左键折叠首组至 19,901 行，下键应跳到 100，上键回到 0，右键展开。检查实际可见、选中和容器焦点。鼠标拖动首行验证浏览器触发 `dragstart` 并写入 ID。End 测量从键盘处理器开始到首个后续保持可见且选中的帧，含自动化调度，只有三次样本。

| 方案 | 导航及折叠 | 拖拽开始 | End 中位 ms | End 后挂载行 | JS 堆 MiB |
|---|---:|---:|---:|---:|---:|
| TanStack | 3/3 | 3/3 | 10.7 | 46 | 5.34 |
| Virtua | 3/3 | 3/3 | 16.2 | 49 | 5.43 |
| Legend | 3/3 | 3/3 | 30.7 | 76 | 8.94 |
| Virtuoso | 3/3 | 3/3 | 15.0 | 49 | 5.42 |
| CSS 窗口 | 3/3 | 3/3 | 14.2 | 400 | 5.23 |

**选 TanStack 的固定行高模式。** 它直接暴露行范围和 DOM，能复用 A 的依赖和索引定位，固定行不需要挂测量 ref。Virtua 和 Virtuoso 都能通过，未提供足以单独引入另一依赖的收益。Legend 需用 `extraData` 显式刷新选中与折叠状态，试跑漏传时光标到了下一组但选中样式没更新。CSS 的 JS 堆略低，固定行也可以自行按索引截窗，但本基线保留了 400 行。五组都需要应用自己处理树语义。未验证跨窗口拖放、拖出视口时源节点存活或实际排序。

## 1 MiB 快照与 Worker

在同一个 Headless Shell 的空白页主线程构造 3,977 条含中英文、数字和数组的记录，按 UTF-8 字节数补齐到 1,048,576 字节。先解码为字符串，预热 10 次，再独立计时 100 次同步 `JSON.parse`。**p50 1.2 ms，p95 1.7 ms，最大 2.1 ms**。不含 UTF-8 解码、IPC、数据校验、合并、React 更新和 Worker 消息传输。

阶段 1 偶发快照可先在渲染进程主线程、React 渲染之外解析。多个窗格不要在同一帧同步解析大快照。真实协议上分别量字节解码、解析、合并到可见更新的耗时。若连续快照与交互争用帧预算，再对比 Worker 做解码、校验、合并并只发送增量的端到端成本。单次解析数字不足以支持把完整对象图跨线程来回复制。

## 接到 Lumi

### A 的滚动契约

按 [账本与订阅设计](../harness-design.md#31-账本是唯一事实来源) 的线程内序号排序。以下 `eventId` 是视图模型里的稳定行标识。新消息流式写入时先分配标识，最终落盘后沿用它，避免增量结束时整行被替换。保留历史记录对象，尾行单独订阅增量，流式合并后每帧至多提交一次。消息数组和 `getItemKey` 不随 token 重建。下面沿用探针的绝对定位方式，参见 [TanStack 的聊天文档](https://tanstack.com/virtual/latest/docs/chat) 和 [实测适配器](probes/virtual-lists/adapters.tsx)。先锁到本次测的 React 适配器和 core。

```tsx
type Position = { kind: 'end' } | { kind: 'target', id: string, align: 'start' | 'center' }
// initialPosition 由窗格提供，navigationEpoch 随显式导航命令递增。
const pending = useRef<Position | null>(initialPosition)
const box = useRef<HTMLDivElement>(null)
const getItemKey = useCallback((i: number) => page[i].eventId, [page])
const v = useVirtualizer({
  count: page.length,
  getScrollElement: () => box.current,
  getItemKey,
  estimateSize: () => 160,
  overscan: 5,
  anchorTo: 'end',
  followOnAppend: true,
  scrollEndThreshold: 0,
})

// 仅在首次打开最新一页、显式回到底部时走 end。
// 定位历史时先用目标周围的一页挂载新实例，再由 layout effect 消费一次命令。
useLayoutEffect(() => {
  if (!pending.current || !page.length) return
  const op = pending.current
  const i = op.kind === 'end' ? page.length - 1
    : page.findIndex(row => row.eventId === op.id)
  if (i === -1) return
  pending.current = null
  v.scrollToIndex(i, { align: op.kind === 'end' ? 'end' : op.align })
}, [page, v, navigationEpoch])

return <div ref={box} style={{ height: '100%', overflow: 'auto', overflowAnchor: 'none' }}>
  <div style={{ height: v.getTotalSize(), position: 'relative' }}>
    {v.getVirtualItems().map(r => (
      <div key={r.key} data-index={r.index} ref={v.measureElement}
        style={{ position: 'absolute', width: '100%', top: 0,
          transform: `translateY(${r.start}px)` }}>
        <Message eventId={page[r.index].eventId} />
      </div>
    ))}
  </div>
</div>
```

- **跟随。** 连续追加新行靠 `followOnAppend`，同一行增高靠 `anchorTo: 'end'` 与实测高度。不要在每次流更新调用 `scrollToEnd`，也别把“离底还有几十像素”视作仍贴底。推荐阈值为 0，验收位置才容许 ±1 CSS px。生产中要在向上滚轮、键盘翻页、触摸或拖动滚动条开始时取消待执行的定位和校正，并记录用户阅读意图。回到底部或点“最新”才重开跟随。极小的亚像素输入与测量同时发生时仍需真机验收。
- **向上分页。** 到顶部附近就用当前最早的游标拉 200 条，按游标去重并限制同一方向只有一个在途请求。回包时先核对线程和导航代次，丢弃过期响应。保持同一列表实例，让虚拟器按旧的稳定 key 找到新位置。不要再手动叠加估算的 `200 × 行高`。

```ts
// older 按时间升序。数据与索引在同一次状态更新中生效。
setPage(current => {
  const seen = new Set(current.map(m => m.eventId))
  const prefix = older.filter(m => {
    if (seen.has(m.eventId)) return false
    seen.add(m.eventId)
    return true
  })
  return [...prefix, ...current]
})
```

- **跳转。** 事件引用携带线程 ID 和事件 ID。已加载就写入 `pending.current = { kind: 'target', id, align: 'center' }` 并递增 `navigationEpoch`。未加载就向 lumid 取前后各约 100 条及目标，按新的页面代次重挂列表，将定位命令作为 `initialPosition` 传给新实例。先挂载，再定位。超高行优先对齐顶部。目标距数据边界太近时补页或接受滚动范围的自然钳制。缺失、折叠、已删除时应给出可定位的父项或明确提示。
- **测量。** 行容器上同时放 `data-index` 和 `measureElement`。避免纵向 margin 折叠。图片尽早提供宽高比。列宽变化时用 ResizeObserver 重测已挂载的行，离屏旧值只作估算。拖动中每帧清空全部缓存会放大抖动。若需作废全部旧宽度测量，先保存锚点，拖动结束后以新宽度重新测量并恢复。极长 Markdown 同一条内部重排时，行顶偏移不能保证同一行文字仍对齐，可把长消息切成稳定的块。

### B 的位置恢复

横向只需要固定宽度占位元素和 `overflow-x: auto`。可用以条带为根的 IntersectionObserver 或由列边界求交。卸载前保留 `{ threadId, eventId, y, pinned }` 和独立的草稿、工具组展开状态、在途数据。焦点所在列和拖拽中的列延迟回收。离屏期间继续合并数据，停止渲染订阅。只存绝对 `scrollTop` 会受前插和列宽变化影响。

```ts
// y 是首个可见行的顶部相对视口的偏移，可能为负。
// 已调用 v.scrollToIndex(index, { align: 'start' })，并已取得目标行。
function correct(box: HTMLElement, row: HTMLElement, y: number) {
  const top = box.getBoundingClientRect().top + box.clientTop
  const dy = row.getBoundingClientRect().top - top - y
  if (Math.abs(dy) > 1) box.scrollTop += dy
}
```

仅在恢复命令仍有效且用户没有接管时做有限次校正。探针在重挂两帧后开始，最多 10 帧，目标还未挂载时重试索引定位。生产可在位置稳定后提前结束。离开时贴底的视图直接定位到新的末尾。离开时在读历史的视图按记录恢复。不要将活动列的跟随状态共享给其他列。

### C 的树与键盘

先把展开的分组按显示顺序展平，建立 ID 到可见索引的映射。折叠时把被隐藏的活动项移回父行。按 §11.2 将待处理项另行保留。一个线程出现在多个区域时，显示 key 要带区域 ID。

```tsx
const rows = useVirtualizer({
  count: visible.length,
  getScrollElement: () => treeBox.current,
  getItemKey: useCallback((i: number) => visible[i].rowId, [visible]),
  estimateSize: () => 28,
  overscan: 20,
})
// 先更新逻辑活动项，按需滚动，等 DOM 挂载后更新 aria-activedescendant。
function activate(nextIndex: number) {
  setActiveId(visible[nextIndex].rowId)
  rows.scrollToIndex(nextIndex, { align: 'auto' })
}
```

焦点保留在可聚焦的 `role="tree"` 容器，行设置 `role="treeitem"`、`aria-level`、`aria-expanded` 和稳定 DOM ID。拖动时在 `dragstart` 保存业务 ID，拖拽预览可移到独立层，必要时通过 `rangeExtractor` 保留源行。投放目标按当前可见顺序重算。行高不再固定时启用动态测量。

## 版本、许可证与适配方式

锁定版本和传递依赖可查 [package-lock.json](probes/virtual-lists/package-lock.json)。以下 gzip 仅计列表库。分发时按对应 MIT 文本保留版权和许可声明。

| 候选 | 实测版本 / 许可证 | gzip 字节 | 接入方式 |
|---|---|---:|---|
| [TanStack Virtual](https://tanstack.com/virtual/latest/docs/chat) | `@tanstack/react-virtual` 3.15.5，`@tanstack/virtual-core` 3.22.3，MIT | 12,943 | `useVirtualizer`，末端锚定、稳定 key、动态测量，overscan 5 行 |
| [Virtua](https://github.com/inokawa/virtua) | `virtua` 0.56.1，MIT | 4,066 | `VList`，仅前插提交时开 `shift`，贴底时在 `onResize` 用 `scrollSize - viewportSize` 跟随 |
| [Legend List](https://legendapp.com/open-source/list/v3/api/) | `@legendapp/list` 3.10.0，MIT | 52,427 | Web 入口 `@legendapp/list/react`，`maintainVisibleContentPosition`、`maintainScrollAtEnd`，阈值 0.001 个视口，树传 `extraData` |
| [React Virtuoso](https://virtuoso.dev/pricing/) | `react-virtuoso` 4.18.28，MIT | 20,402 | 社区 `Virtuoso`，前插时同步递减正数 `firstItemIndex`，`followOutput` 配合贴底时的 `totalListHeightChanged` |
| CSS 窗口 | 自写，无列表库 | 0 | `content-visibility: auto`、浏览器滚动锚定、`contain-intrinsic-block-size: auto 156px`，两页共 400 行，距边缘 360 px 时滑动一页 |

另外三种库的像素缓冲配置为 640 px，TanStack 的行数缓冲与此不严格等价。Virtua、Virtuoso 和 CSS 的适配器自己跟踪滚轮方向，向上退出、向下到达底部恢复。比较对象包括这些集成逻辑，不能据此断定任何库在所有配置下都存在相同问题。

**商业授权边界。** [Virtuoso Message List 官方许可](https://virtuoso.dev/message-list/licensing/) 明确把 `@virtuoso.dev/message-list` 单列为商业产品，生产使用需按开发者授权，非生产评估有 30 天试用。本次没有安装、测量或推荐该包。

## 复现与测量边界

从仓库根目录进入 [探针工程](probes/virtual-lists/package.json) 执行。需要 Node 和 PowerShell 7，以下为 Windows x64 命令。其他系统将 `CHROMIUM` 环境变量指向等价的 Chromium 可执行文件即可跳过安装脚本。Playwright 自带版本与目标相差五个大版本，故显式指定浏览器。

```powershell
Set-Location docs/research/probes/virtual-lists
npm ci
./install-chromium.ps1
npm run bench
npm run summary
npm run edges

# 单独复测推荐的贴底阈值
$env:LISTS = "tanstack"
$env:STRICT = "1"
$env:OUTPUT = "strict.json"
node run.mjs
node summarize.mjs strict.json
```

- 机器为 Windows 11 10.0.26300，i7-11800H，16 个逻辑处理器，15.9 GiB 内存。Node 25.2.1，Vite 8.4.6 生产构建，React 与 React DOM 19.3.1，TypeScript 7.1.2，Playwright 1.66.1。2026-12-29 核对的 [Electron 稳定版 45.8.2](https://releases.electronjs.org/release/v45.8.2) 内置 Chromium 156.0.8078.159。实测 [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) Headless Shell 156.0.8078.80，同主版本和构建分支，补丁版本不同。视口 1720 × 820，DPR 1。无 CPU 限速。
- [行构造](probes/virtual-lists/rows.tsx) 使用本地生成的中英文文本、已渲染的段落和行内代码、多行代码、工具按钮、本地 SVG 图片。常规行至少 24 px，每 97 条含一条 3000 px 代码行。无网络和真实 AI。没有在循环里重跑 Markdown 解析、语法高亮、diff 或图片网络解码。结论只覆盖列表和合成内容布局。
- [驱动](probes/virtual-lists/run.mjs) 为每个场景新建页面，轮换候选顺序，串行跑三轮。A 单栏 820 × 720，B 四栏各 420 × 720。每栏独立 20,000 条，初始 ID 200–20199，尾行独立订阅，每次追加一行 20 px，目标 30 Hz，90 次约 3 秒。用末行实际位置验证贴底。开始前如对齐末尾误差大于 1 px，先设置到滚动范围底部，见原始数据 `miss`。B 先测四栏都可见的持续负载，随后收窄条带并做回收恢复。
- [浏览器内采样](probes/virtual-lists/main.tsx) 用相邻 rAF 回调的 `performance.now()` 间隔。先按每轮最近秩计算 p50 和 p95，再分别取三轮中位数。长任务为 PerformanceObserver 捕获的开始于流式区间的 ≥50 ms 主线程任务，跨轮求和。帧间隔含等待刷新和采样成本，不能当作 JS 执行时间。跳转、拖宽等另测，不在流式帧分布内。
- 内存为流结束或树交互后，CDP 强制 GC 后的 `Runtime.getHeapUsage.usedSize`，取三轮中位数。所有列表代码都在同一测试包内，页面 JS 堆包含数据、运行时和探针，未覆盖 DOM 原生内存、GPU、整个 Electron 进程和峰值。DOM 节点数来自 `Memory.getDOMCounters`。gzip 单独以 Vite 打包实际使用的单一导出，React 和 React DOM 外置，生产压缩后 gzip 级别 9。CSS 的 0 表示没有额外列表库，不含自写窗口代码。
- 顶部相对偏移按同一 ID 的 DOM 矩形计算，三轮报告最大绝对误差，保留亚像素。空白样本检查视口中线左侧 20 px 的行覆盖，命中失败时检查可见矩形以排除临时 `pointer-events: none`。这能抓到整屏无行和部分间隙，不能证明合成器没有闪烁，也无法发现所有局部空洞。计时不是录屏或 GPU 呈现时间。
- [分轮数据](probes/virtual-lists/results.json) 与 [统计脚本](probes/virtual-lists/summarize.mjs) 可直接核表。[补测数据](probes/virtual-lists/edges.json) 由 [独立脚本](probes/virtual-lists/edges.mjs) 生成。主跑可用 `LISTS`、`RUNS`、`TICKS`、`OUTPUT` 覆盖候选、轮数、次数和输出文件。五方对照使用默认值，0 阈值复测设置 `STRICT=1`。不要从这台机器上十分之几毫秒的差距推断跨设备排名。

阶段 1 接入后需在真实 Electron 窗口验收长代码块、图片解码、DPI 缩放、高刷新率、连续触控板手势、并发分页与取消，以及切列后旧回包和新流式事件竞争。还没有对接真实 lumid、做长时间泄漏测试或用读屏器测试。

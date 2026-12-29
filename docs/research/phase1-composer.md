# Lumi 阶段 1 输入框选型与验证

2026-12-29 · Windows 11 · React 19 + TypeScript · [原型与测试](./probes/composer/) · [设计背景](../harness-design.md#11-界面)

**建议选 CodeMirror 6，直接使用 state、view、commands，关闭代码编辑器特有的交互。** 两个原型各通过 30 项功能测试，中文和日文组合输入在这批样例中打平。决定性差异是大段粘贴。1 MiB 多行日志在 CodeMirror 里同步处理的中位数为 **6.7 ms**，ProseMirror 为 **109.4 ms**。即使把 1 MiB 切成 524,288 个短行，前者也没有测到长任务。代价是增加 41 行适配代码和约 21.5 KiB gzip，主要要自己维护芯片与撤销历史的一致性。

**上线前仍需用系统输入法验收。** CDP 能在 Chromium 里发出真实的组合事件，但没有运行系统输入法的候选窗。正式采用前应在目标 Electron 版本上用微软拼音和 Microsoft IME（日文）复测。此次只运行本地搜索和模拟发送，没有连接真实模型或 `lumid`。

## 先从四个候选中选两个

初筛先看文档、npm 发布包里的源码和类型声明。优先保留能直接表达原子节点的方案，以及能从渲染机制上应对长文本的方案。

| 候选 | 依据和取舍 |
| --- | --- |
| ProseMirror，直接用 | 入围。[NodeSpec](https://github.com/ProseMirror/prosemirror-model/blob/master/src/schema.ts) 能表达行内原子叶节点，节点属性跟随事务、剪切片段和历史。还提供坐标映射与[组合输入处理](https://github.com/ProseMirror/prosemirror-view/blob/master/src/input.ts)。直接使用能测到最小文档模型的开销。 |
| Tiptap | 同一引擎的另一个接入方式。[ReactNodeViewRenderer](https://tiptap.dev/docs/editor/extensions/custom-extensions/node-views/react) 简化组件挂载。核对了 `@tiptap/react@3.35.3` 的 `src/ReactNodeViewRenderer.tsx`，它还是返回 ProseMirror NodeView。这里无需富文本、Markdown 或 StarterKit，仅为这层封装再占一个实验名额收益小。没有测 Tiptap 的速度或体积。 |
| Lexical | 本轮未做原型。[DecoratorNode](https://lexical.dev/docs/concepts/nodes) 可直接挂 React，0.54.0 的 `LexicalDecoratorNode.ts` 默认行内、可键盘选中，也能定制删除。其[纯文本插件](https://github.com/facebook/lexical/blob/main/packages/lexical-plain-text/src/index.ts)已有粘贴、拖放命令，仍需覆盖 Lumi MIME、落点和 parts。和 ProseMirror 同属文档树路线，后者有直接的坐标 API、节点历史，便于做对照。没有证据表明 Lexical 的 IME 或性能更差。 |
| CodeMirror 6 | 入围。[视口与长行省略](https://github.com/codemirror/view/blob/main/src/viewstate.ts)能减少实际排版量。用 [atomicRanges](https://github.com/codemirror/view/blob/main/src/editorview.ts) 和替换装饰渲染芯片，重点验证历史、位置映射和 IME 是否可靠。 |
| 原生 contenteditable | 淘汰。[plaintext-only](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/contenteditable) 可以去掉粘贴格式。仍要自行把浏览器的文本节点、`div`、`br` 和不可编辑子树映射成稳定位置，处理不可编辑节点两端的光标、跨节点删除、组合期 DOM 变动和撤销。手工插入 React 芯片后还要让文本与芯片共用一条撤销记录。两套库里已经有相当多处理这些问题的代码。 |

## 实测结果

[测试入口](./probes/composer/test.mjs) 启动只监听回环地址的 Vite preview，分别加载两个独立的生产构建。环境为 i7-11800H、Windows 11 build 26300、Node 25.2.1、Vite 8.4.6、TypeScript 7.1.2、Playwright 1.64.0、Chromium Headless Shell 156.0.8078.4，视口 1280 × 720，无 CPU 降速。

| 功能断言 | ProseMirror | CodeMirror 6 |
| --- | ---: | ---: |
| 六类 parts 往返、React 图标与说明、占位符、纯文本、恢复草稿后历史隔离 | 1/1 | 1/1 |
| 两侧移动、整颗删除、相邻芯片替换、字面 U+FFFC、撤销与重做 | 2/2 | 2/2 |
| 中日文 × 空白、芯片前、芯片后、两颗之间 × 两种 Enter，核对内容、光标、发送次数和历史 | 16/16 | 16/16 |
| 两种输入法连续跨芯片编辑、触发符预编辑与取消、已有菜单切入 IME 再提交 | 3/3 | 3/3 |
| 异步模糊搜索、旧响应、上下键、Tab、Enter、Esc、邮箱/路径、仅消息起始的斜杠 | 2/2 | 2/2 |
| 自定义 MIME 拖入文本中间与落点指示、空文档拖入磁盘文件和图片、剪贴板 PNG | 2/2 | 2/2 |
| 真实复制/剪切/粘贴恢复芯片、HTML 降级、普通 `@Atlas` 粘贴后按 Enter 仍是文本 | 3/3 | 3/3 |
| Shift+Enter、Enter 模拟发送、超过 200 px 内部滚动 | 1/1 | 1/1 |
| **功能合计** | **30/30** | **30/30** |
| **另计 1 MiB 粘贴响应预算** | **0/3** | **3/3** |

### 粘贴耗时

[基准脚本](./probes/composer/benchmark.mjs) 用 `navigator.clipboard.writeText` 写入 Chromium 剪贴板，再发 Ctrl+V，检查 `paste.isTrusted`、全文逐字相等和光标在末尾。每种先预热一次，再测五次。输入均为 1,048,576 字节 ASCII，按 LF 计。Windows 剪贴板可能将 LF 扩成 CRLF，读取和规范化的成本包含在内。

本轮把“不能卡顿”具体化为五次都没有 [≥50 ms 的主线程长任务](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongTaskTiming)，且每次到第二个 `requestAnimationFrame` 回调均低于 100 ms。这是实验判据，实际产品可再调整。两个计时都从捕获 `paste` 开始，同步耗时到编辑器处理器返回为止，双帧耗时近似反映浏览器得到一次绘制机会的时间。两者均不含剪贴板写入、按键到事件分发、事后全文校验、保存或发送。双帧耗时无法精确表示屏幕出像时间。

| 1 MiB 样本 | 引擎 | 同步中位数 ms | 双帧中位数 ms | 双帧范围 ms | 出现长任务的次数 / 最长 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 单行，无空格 | ProseMirror | 123.7 | 140.6 | 138.1–154.3 | 5/5 · 132 |
| | CodeMirror | 6.9 | 30.9 | 30.0–31.1 | 0/5 · — |
| 日志，8,192 行，每行 127 字符 + LF | ProseMirror | 109.4 | 128.8 | 127.6–142.4 | 5/5 · 119 |
| | CodeMirror | 6.7 | 30.9 | 30.1–32.5 | 0/5 · — |
| 极短行，524,288 次 `x\n` | ProseMirror | 1,143.5 | 1,414.4 | 1,326.3–1,705.4 | 5/5 · 1,446 |
| | CodeMirror | 28.4 | 31.5 | 28.7–37.1 | 0/5 · — |

两边都用一次事务粘贴完整文本并滚动到末尾，均未折叠为附件。ProseMirror 原型已经用单层文档和文本内换行，仍需把整段文本交给浏览器布局。CodeMirror 可以让超长行中远离视口的部分不进入 DOM。开发时另测过单行 1 MiB，ProseMirror 编辑区的 DOM 文本长 1,048,576，CodeMirror 约 1 万，两个模型都保存了全文。

极短行也暴露了 CodeMirror 的成本。最初用通用换行正则处理 Windows 剪贴板，极短行曾测到约 101 ms 同步耗时。改为统一规范化 CRLF 和孤立 CR，显式配置 `EditorState.lineSeparator.of('\n')`，表中是修改后的完整重跑。最终该样本的预热同步耗时为 36.3 ms。这里没有测跨机器、中文大段排版或多个繁忙窗格，不应把这组数当成所有输入的上限。

### 代码、包体与许可

| 原型 | 编辑器运行依赖 | 专用 / 含共享代码行数 | JS gzip | CSS gzip | 合计 gzip | 许可证 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| [ProseMirror](./probes/composer/pm.ts) | model 1.26.0、state 1.4.4、view 1.46.0、history 1.5.3 | 66 / 375 | 131,629 B | 866 B | 129.4 KiB | MIT |
| [CodeMirror 6](./probes/composer/cm.ts) | state 6.7.6、view 6.44.5、commands 6.11.2 | 107 / 416 | 153,873 B | 636 B | 150.9 KiB | MIT |

[构建脚本](./probes/composer/build.mjs) 分别构建两个入口，逐 JS/CSS 文件用 Node 默认 `gzipSync` 后相加。数字包含 React、React DOM 19.3.1、共享交互与测试桥，不含 HTML、Vite 服务、测试程序和 Electron，也没有扣除将来主应用已加载的 React。共享 309 行包含 parts/徽章 50、键盘与组合输入 80、菜单 81、拖放与剪贴板 98。行数排除空行、独占行的 `//` 注释、CSS、HTML、服务器、构建与测试。[锁文件](./probes/composer/package-lock.json) 中两组生产依赖及其传递依赖登记均为 MIT，发布时保留相应版权和许可声明。开发工具单列。

## 推荐实现的关键约束

### 1. 芯片与历史必须一起变更

[CodeMirror 适配器](./probes/composer/cm.ts) 的一个芯片占一个 UTF-16 位置。文本中放 U+FFFC，`StateField<DecorationSet>` 同时为 `EditorView.decorations` 与 `EditorView.atomicRanges` 提供范围。每个 `[from, from + 1)` 上的 `Decoration.replace` 携带 `BadgeWidget(part)`。由 [React 组件](./probes/composer/parts.tsx) 渲染图标、名字与悬停说明，容器设为不可编辑，销毁 widget 时卸载 React root。只在有装饰范围的位置恢复芯片，用户直接输入 U+FFFC 仍是普通文本。

插入时一笔事务写入文本、芯片范围和新光标。已有范围随 `tr.changes` 映射。用 [invertedEffects](https://github.com/codemirror/commands/blob/main/src/history.ts) 收集编辑前被删除的芯片，为撤销生成恢复范围的 effect，重做也经过同一路径。只依赖文本历史会留下没有身份的占位符。`atomicRanges` 约束基于光标移动的命令，程序直接改选区仍需维护位置。原型只开单选区、换行和基本键位，不加载语法高亮、自动缩进套件或 Markdown 渲染。

对照方案的定义更短。ProseMirror 的 `doc` 只允许 `inline*`，保留空白，`chip` 是 `inline: true, atom: true, selectable: false` 的叶节点，属性存 part，NodeView 挂载同一 React 组件。历史随文档保留属性。如果产品将大段粘贴改为独立附件，可以重新评估这条路线。

### 2. 输入法优先于菜单和发送

[事件处理](./probes/composer/composer.ts) 在编辑器外层捕获。组合开始立刻收起菜单、取消在途请求。组合期间检查会话标志、引擎的 `compositionStarted` 或 `composing`、键盘的 `isComposing` 和兼容值 229。让输入法处理候选键，不执行发送、选项确认、换行和撤销快捷键。组合结束后等待编辑器消化 DOM 变更，在下一帧按最终光标重新查询。不要每次 React 渲染都回写全文、重建编辑器，或把预编辑文字持久化为草稿。

**只拦截 `keydown` 会漏掉浏览器的额外换行。** 在 `keydown` 停止 Enter 传播后，CDP 的 `rawKeyDown` 测试通过。加上 Playwright 完整 Enter 后，Chromium 还会发出 `isComposing=false` 的 `beforeinput`。在文件芯片后输入“に”再提交“日”，ProseMirror 曾留下“に日”，CodeMirror 曾多出两个换行。修正是在组合会话内仅阻止额外的 `insertParagraph` 与 `insertLineBreak`，保留 `insertCompositionText` 和候选提交。两套引擎的两种按键路径现均通过。

[自动化](./probes/composer/test.mjs) 使用 `Input.imeSetComposition` 反复更新 `n → ni → nihao` 和 `に → にほん → 日本`，检查 Enter 的 `isTrusted`、`isComposing`，再用 `Input.insertText` 提交“你好”或“日本”。候选由测试指定。实机仍要测候选窗回车、再次回车发送、日文分段转换、Esc 取消、焦点切换和跨窗格恢复，特别注意系统先结束组合再送出无标记的按键的情况。不要靠固定延时吞掉用户下一次正常回车。

### 3. 菜单只读光标附近

[菜单插件](./probes/composer/suggest.ts) 只处理折叠选区，取光标左侧最多 67 个 UTF-16 单元，查询限制 64 个单元。只在开头或空白后识别 `@` 和 `$`，`/` 必须在消息的绝对位置 0。测试覆盖了 `C:\src\$foo`、`/dir/@foo`、`a@b.co` 和第二行开头的 `/help`，这些输入都没有发起查询。消息起始的绝对路径在刚打出首个 `/` 时和命令存在歧义，出现第二个路径分隔符即关闭。类似地，空白后单独起头的 `$HOME` 可能先作为查询。

[Vite 中间件](./probes/composer/vite.config.ts) 在本地对线程/文件/目录、skill/MCP 工具、命令三组固定数据做异步子序列匹配，故意让空查询晚于非空查询返回。更新、失焦、Esc 或组合开始时中止旧请求，丢弃晚到的结果。方向键循环选择，Enter/Tab 确认并只替换触发区间，等待结果时 Enter 不发送。命令写回普通文本。焦点留在有名称的多行 textbox，通过 listbox、option、`aria-activedescendant` 标记选择。已测键盘和基础角色，未测读屏软件。生产接入时每个窗格使用独立的 DOM id、插件状态和查询作用域。

### 4. 拖放、剪贴板和附件

[传输处理](./probes/composer/transfer.ts) 在捕获阶段接管事件。拖动期间用客户区坐标调用 `posAtCoords`，再用 `coordsAtPos` 放置独立的竖线，不动当前选区。drop 时重新命中并按该位置插入。CodeMirror 空行的精确命中曾返回 null，空文档现固定落在 0。测试用 CDP `Input.dispatchDragEvent` 传 `application/x-lumi-thread`（JSON 含 id）和真实磁盘路径，断言指示线、插入位置与清除。未操作 Windows 资源管理器。

复制同时写可读的 `text/plain` 和 `application/x-lumi-parts+json`。粘贴按合法结构化数据、File、纯文本、仅 HTML 降级的顺序处理。HTML 只抽文字和常用换行，不插入来源 DOM。显式粘贴不启动菜单。普通 `@Atlas` 直接按回车仍为文字。按[设计第 6 节](../harness-design.md#6-子代理之间能不能互相通信)，引用可授予线程权限。自定义 MIME 可被外部提供，原型仅做字段校验。生产版须校验来源与可引用范围，由 `lumid` 在发送时复核权限，不能只凭 MIME 或显示名授权。

浏览器原型对普通磁盘文件只保留文件名。Electron 应在 preload 用 [webUtils.getPathForFile](https://www.electronjs.org/docs/latest/api/web-utils) 解析真实文件并交给受限接口，区分本机和远程机器。图片是有位置的附件引用 `{type: "image", id, name}`，二进制单独放在页内 Map。重载后需要持久附件存储，跨窗口复制还需解析附件 id 和访问范围。未验证真实上传、跨设备文件或完整目录拖放。

### 5. 草稿和发送只交换 parts

按顺序遍历范围，间隙输出 text，芯片取原始 part，保留线程 id、文件/目录 path、skill name、工具 server/name 和图片 id/name。反向构建文本与范围时使用 LF，合并相邻文本、略去空文本。往返以该规范形式为准。不要从 DOM、标题或渲染字符串推断类型。恢复另一线程时创建独立状态并清空旧历史。正式版按[设计第 11 节](../harness-design.md#11-界面)把草稿写到线程所在的 `lumid`，只在组合结束后合并写入，发送前取完整快照。原型用页内对象模拟恢复，Enter 只展示 JSON。

## 复现

在仓库根目录运行。已安装对应 Chromium Headless Shell 时可略过浏览器安装。

```powershell
Set-Location docs/research/probes/composer
npm ci
npx playwright install chromium --only-shell
npm test
```

`npm test` 先做类型检查、独立生产构建、gzip 和行数统计，再运行自动化与性能采样。功能、全文或光标断言失败会返回非零退出码。时序受机器负载影响，性能单独打印 `budget: PASS/FAIL`，请同时检查该字段。手动试用可运行 `npm run dev`，在 Vite 输出的地址后加 `/cm.html` 或 `/pm.html`。两页都可拖动下方的 Atlas 线程。我还在两个开发入口分别试过键入 `@`、等待列表、按 Enter 插入 Atlas 芯片。

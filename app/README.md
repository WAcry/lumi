# Lumi 桌面端 · 阶段 1

连接本机和远程 lumid，在横向条带中并排阅读对话、派发任务和处理请求。

## 运行

需要 Node.js 24.4+、npm 和仓库 `go.mod` 指定的 Go。进入 `app/` 后执行以下命令。

```sh
npm ci
npm run dev
npm run build
npm test
```

- `dev` 启动 Vite 和 Electron，渲染进程支持 React Fast Refresh 和 CSS 热更新。改主进程或 preload 后重启开发命令。
- `build` 构建仓库的 `cmd/lumid` 到 `resources/`，检查 TypeScript，输出到 `dist/`。用 `npx electron .` 打开生产构建。指定 `LUMI_BIN` 可以跳过 Go 构建并使用已有程序。
- `LUMI_HOME` 默认是用户目录下的 `.lumi`。在“设置”的“机器”中添加 SSH 别名或 `me@example.com`，端口、密钥和跳板机写在 `~/.ssh/config`。可用 `LUMI_SSH` 指定 SSH 程序。
- `test` 会重新构建、运行单元和 Electron 测试。设置 `LUMI_SCREENSHOTS=1` 时才会重写 [screenshots](screenshots/) 里的截图。测试使用独立临时目录，将默认实例和会话都明确设为 `fake`，并清空远程列表。手动开发时仅设置 `LUMI_FAKE=1` 会注册假适配器，仍需指定 `-H fake` 或配置默认实例。

## 开始对话

- 新建时沿用已选目录，首次使用从目标机器的用户主目录开始。点击目录可以浏览子目录、最近使用的位置和 Windows 盘符。键入路径前缀后按 Tab 补全，Alt+↑ 返回上级。也可以全程用鼠标选择。
- `@` 引用本机或当前远程机上的文件、目录与会话。`$` 选择技能、MCP 服务和工具。消息开头的 `/` 只按技能名前缀补全。按 Tab 补全，选中候选项或输完整技能名后可按 Enter 插入。手输的其他斜杠文本照常发送，具体行为由客户端决定。悬停或点击技能与工具可以查看说明。
- Lumi 保存消息后，对话里立即显示正文和附件。客户端确认较慢时，消息下方会显示“等待确认”。如果会话出错，可以直接在原消息下方重试投递。
- 生成中可在发送按钮旁选择插话或排队。队首消息可直接插入当前回合。停止按钮始终单独可用。窄栏用图标显示推理强度与权限，悬停可看完整值。设置旁的时钟表示下一回合生效。
- 时间线只展示客户端公开的思考内容。收起时显示首行，空内容自动隐藏。展开操作记录可以查看原始命令、输出和文件差异。助手回复和代理间的消息始终展开。只有超过 32 行且超过一屏半的用户消息才会折叠，搜索会自动展开并定位到匹配文字。超长工具结果保留预览，截短的命令不提供一键复制。点击顶部上下文条查看最近一次输入、缓存命中率、输出和可用的细分数据，空闲时可在这里压缩上下文。

## 设置

点击侧栏齿轮、按 Ctrl+,（macOS 为 ⌘,）或在命令栏选“设置”。上下键切换页面，Tab 移动焦点，左右键切换分段选项，Esc 关闭。修改即时生效，失败时在对应行显示错误。

- **缩放界面**　按住 Ctrl 滚动鼠标滚轮，也可以按 Ctrl 加 `+` 或 `-`，Ctrl+0 还原到 100%。macOS 用 ⌘。比例范围是 75%–175%，重启后保留。空间不足时，侧栏暂时浮出，恢复窗口宽度后沿用原来的固定状态和宽度。
- **外观**　可选六组窗口配色或“跟随实例”。分别选择界面、正文和等宽字体，按需修改正文字号、行距和代码字号。点击字体按钮后可以搜索本机字体，也可以用逗号输入多个字体，例如 `Cascadia Mono, Microsoft YaHei`。后面的字体补上前一个字体缺少的字符。还原字体与排版会保留窗口缩放、配色和密度。
- 代码块、文件差异和命令输出默认自动换行。各块标题行可以单独切换，复制仍保留原文。当前窗格会记住展开的工具、文件差异和单块换行选择，滚过很远再回来也保留。修改外观里的换行开关会重新统一当前各块的显示方式。
- 在一条长回复里改字号或缩放时，尽量保留顶部正在阅读的段落和代码行。若缩放后只能显示一栏，滚轮缩放保留指针下的窗格，键盘缩放沿用当前焦点。
- 主进程在创建窗口前读取 Electron `userData/settings.json`。`theme` 为 `system`、`light` 或 `dark`，`density` 为 `compact`、`default` 或 `comfortable`。`frame`、`typography` 和 `zoom` 记录该桌面的配色、排版和缩放。`machines` 按显示顺序保存 SSH 主机，本机始终在最前面。移除机器只断开连接并移除本机记录。
- 安装和更新调用本机 `lumid remote install HOST`，成功后重新连接。开发环境先在仓库根目录执行 `go run ./scripts/dist`，让 CLI 能在根目录的 `dist/` 中找到 Linux 和 macOS 目标程序。分发时把这些程序放在本机 lumid 旁边。正在运行的旧版守护进程继续使用原进程，重启后才会报告新版本。
- 每台机器通过 `config.get` 和 `config.set` 管理自己的 `config.json`。可改实例名、颜色、默认实例、自动归档、空闲释放和唤醒上限。每个实例可以选择新会话的模型、推理强度、权限和可用模型。未指定的选项由对应客户端提供，Claude 的版本号来自该账户返回的模型列表。MCP 和技能沿用客户端的配置。高级启动选项手动修改后重启该机器上的 lumid。
- 首条正文超过 36 个字符或含多行时，自动命名会额外请求一次标题。命名模型跟随该实例的新会话模型，未指定时沿用客户端的选择。在“设置 → 机器”展开实例，可单独指定“命名模型”，也可选“会话标题 → 使用首行”跳过请求。手动命名优先，分支沿用原名加“的分叉”，委派用父会话给出的名称。
- `LUMI_SCREENSHOTS=1` 下运行 `node --test tests/settings.test.cjs` 可更新设置的明暗两套截图。测试使用私有用户目录、两个独立的 lumid 和测试 SSH 程序。

## 目录

| 路径 | 内容 |
| --- | --- |
| [src/main](src/main/) | 窗口、preload、MessagePort、连接和协议客户端 |
| [src/shared](src/shared/) | 消息类型、index 更新、会话关系、分组和状态文字 |
| [src/renderer](src/renderer/) | React 外壳、index store、虚拟列表、窗格条带、对话和输入框 |
| [scripts](scripts/) | 构建 lumid、启动 Vite 和 Electron |
| [tests](tests/) | 协议、侧边栏单测，Go 账本夹具和 Playwright 测试 |
| [screenshots](screenshots/) | Windows 桌面截图，包含浅色、深色和多栏布局 |

## 连接与状态

- `frames.ts` 按大端读取 u32 长度和通道，长度含通道、不含长度字段，范围 4 至 1,048,576。支持拆包和粘包。通道 `0` 传 JSON，通道 `0xffffffff` 上传图片。
- `preferences.ts` 保存远程列表，`transport.ts` 建立连接。本机用 Windows 命名管道或 Unix socket。非默认 Windows 目录用小写绝对路径的 SHA-256 前 8 字节作十六进制后缀。拨号失败时每次断线期间只发起一次 `serve --detach`。远程复用 Go 的 SSH 参数和数字版本选择脚本，通过标准输入输出通信。
- `client.ts` 完成协议 3 握手、ping/pong 和 30 秒收帧超时。断线后从 250 ms 起指数退避，上限 15 秒。每个命令使用随机 UUID。等待响应期间重连会重发同一份字节，最长等 120 秒。目标机器 ID 改变时废弃旧命令和游标。
- 每个 topic 独立保留游标。每次订阅使用新的 `gen`，主进程丢弃与当前订阅不匹配的帧。分页结束才发布完整快照，index 的两个数组分别合并。增量按序号替换摘要及其待办。会话 delta 按 UTF-8 字节偏移接受连续片段、丢弃重复片段。收到 reset 或发现缺口就清空该 topic 并无游标重订。重连时从最后完整游标续订，未完成文本前缀由服务端重放。
- preload 转交专用 MessagePort 和本机文件路径接口。主进程检查操作名是否在允许列表内、`args` 是否为对象且不为 `null`，字段由 lumid 校验。每台机器上线时，index store 通过 `status` 取得公开的实例信息和默认实例，随后接收 index 上的 `status` 更新。渲染进程开启沙箱和上下文隔离，没有 Node API。index store 每帧最多通知一次，React 用 `useSyncExternalStore` 订阅。折叠只重算行数组，行键区分机器、区域和会话，`scrollEndThreshold: 0`。

## 整理会话

- 点击左上角的“全部项目”，按名称、路径或机器找到一个项目。项目由机器和工作目录确定。可以给项目改显示名、置顶，或点项目标题上的加号新建会话。每个项目和“全部项目”各自保留新建草稿、附件和目的地。只看一个项目时，路径旁的“…”也可以管理项目。选择工作目录时，用过的项目排在最前，直接输入名字就能找到。项目在一天之内不换位置。
- 侧栏可以按项目或最近活动排列，也能只看进行中、未读或有草稿的会话。“有草稿”根据此桌面打开过的输入框筛选。清除筛选时保留当前项目。展开长项目可查看其余会话。折叠后仍能看见活动提示。切换项目时，“等你处理”和“稍后处理”仍然可用。
- 把常用会话拖入置顶区，再拖动调整顺序。从置顶区或任务组拖到下面的项目，就回到自己的项目。分叉跟随来源。想把不同目录的会话放在一起时，在底部新建任务组，把会话拖进去。也可用“多选整理”，按住 Shift 连选，再点“移到任务组”。解散任务组会保留所有会话。
- 鼠标移到空闲会话上，点击“搞定”就会在 Lumi 中归档。多选时点已选数量可以检查跨项目选中的会话，确认后批量搞定。打开“已搞定”可以按标题、来源或目录搜索，直接阅读或恢复。把会话拖到“已搞定”也可以。操作只改变 Lumi 的列表，Codex、Claude Code 和工作区文件保持原样。
- 搞定、稍后处理、置顶、分组和排序都能用 Ctrl+Z 撤销。指针停在列表上时，处理过的行变灰留在原位，连点不会误伤下一行。
- “等你处理”从等得最久的开始，Ctrl+J 依次打开。子会话的请求写明属于哪个会话，父会话那一行显示几个在运行、几个在等你。侧栏收起或滚走时仍能看到数量。
- 自动归档默认检查七天内没有活动的会话。仍在打开、置顶、有待办、提醒或已保存草稿的会话会保护整组委派任务。手动搞定时草稿仍然保留。
- 点击时钟选择“稍后处理”，可以改期、取消或无限期搁置。到期时提醒出现在“等你处理”，不会启动模型。需要批准的请求会立即出现。
- Ctrl+Tab 和搜索框的最近列表会跳过已归档和暂缓的会话。输入关键词仍能找到它们。

## 预览、画中画和地图

- **预览。** 鼠标在左栏、后台标签或对话引用上停一下，旁边会出现卡片，显示最近的提问、回复和正在做的事。移到相邻会话立即切换。键盘用空格打开，方向键继续浏览，Esc 关闭。预览只读已保存的内容，不唤醒模型，也不清除未读标记。
- **画中画。** 按住 Shift 点击会话，或点窗格标题栏的按钮，会话就变成浮在上面的小窗，可以同时开多个。小窗实时更新，可以直接回复和审批。拖动时吸附窗口边缘和其他小窗，八个方向都能缩放，双击标题放回窗格。小窗靠边时，旁边的正文会让出位置。让不开时，没有挪动过的小窗会避开正在使用的窗格，或停在输入框上方。Ctrl/⌘+Shift+O 切换当前会话，Ctrl/⌘+Shift+H 缩起全部小窗，再按一次恢复原样。
- **缩在原地。** 点小窗标题上的缩起按钮，它在原处变成一枚半透明的小条。鼠标一指就在原处张开，可以直接批准，移开又缩回去。几枚小条挨在一起时，小窗在旁边张开，可以沿着小条逐个看。点击会张开并开始输入，Esc 缩回，图钉让它一直张开。小条可以拖到不挡内容的地方。按住 Shift 点窗格标题栏的画中画按钮，直接缩成小条。同一个会话只在一处出现，阅读位置和草稿跟着走。
- **移到桌面。** 把小窗拖出 Lumi，或点标题上的按钮、按 Ctrl/⌘+O，它就成为独立窗口，浮在浏览器和其他应用上方，照样能回复、审批和缩成小条。最小化 Lumi 不影响它。“收回 Lumi”让它回来，在侧栏里点它则回到窗格。
- **Agent 地图。** 从侧栏底部或“会话关系”打开，占用窗格的位置，侧栏和画中画照常可用。每张卡片直接显示最近一次提问、回复和正在进行的操作。再点一次地图按钮或按 Esc，回到原来的窗格和阅读位置。
- 画布可以朝任意方向拖动，滚轮也能移动。按住 Ctrl 滚动或双指捏合可缩放，缩到 80% 以下只显示标题和状态，停在卡片上仍能预览。实线是委派，虚线是分叉，点线是侧聊。
- 有下级会话的卡片可以折叠，数字是收起的会话数。已搞定的会话默认收起。收起的会话里有请求时，数字变成琥珀色。点左上角的“等你处理”依次跳到这些会话，卡片会停在小窗没有挡住的地方。

## 窗格条带

- 单击会话替换当前窗格，中键或 Ctrl/⌘+单击在右边插入。在“设置 › 外观 › 打开会话”里可以改成每次打开新标签页。
- 一栏可以放几个标签页，显示在这一栏上方的标题栏里。把会话拖到窗格标题栏，或按 Ctrl/⌘+T 添加。Ctrl/⌘+PageUp/PageDown 切换，中键关闭，拖动可以排序、换栏或单独成栏。
- 已打开的会话会直接获得焦点。用 Ctrl+Alt+←/→ 切换窗格，用 + 或 Ctrl/⌘+N 回到新建会话输入框。
- 自动宽度随窗口变化，优先让三栏平分可视区。每栏最小宽度为 360 px，剩余区域更窄时单栏占满可用空间。新开一栏时，如果暂时收起侧栏就能放下两栏，Lumi 会自动让出空间。关回一栏时侧栏恢复，也可以随时手动展开。拖动窗格分隔线只调整相邻两栏。侧栏和窗格分隔线都可用左右键调整宽度，按住 Shift 加大步长，双击或按 Enter 还原。横向滚动可用触控板或 Shift+滚轮。放不下所有窗格时，顶部显示左右箭头和当前序号。点序号可直接跳到任一窗格。
- 标题栏的“会话关系”可以打开子会话、原生子代理、分支、侧聊和旧版本，也可以从这里并排打开或拖动。置顶后在侧栏直接访问。重新编辑会归档旧版和草稿，工作目录里的文件保持原样。主会话运行期间可以打开侧聊，首问附带从最近分叉点到发送时的主要进展。选定历史回合发起侧聊时只带到该回合为止的对话。
- 在父窗格可以处理后代的审批。长请求读取完整内容后才显示操作按钮，支持分段查看、跳到开头或末尾和复制全文。
- 桌面端为每个配置目录生成独立的 `device-id`。更改电脑名后，原来的布局、草稿和远程图片引用仍归同一个配置目录。
- 草稿与图片上传归属会话。卸载编辑器后上传仍可完成。上传途中按 Enter，图片传完后自动发出，期间改动内容或上传失败则取消。同次启动期间，最近 12 个离开的输入框还会在内存里保留光标位置、选区和撤销历史。草稿内容发生变化或重启之后重新加载正文和附件。从不同设备同时编辑同一份草稿，会分别保留各自的版本。同一台机器的 SSH 别名共享会话入口。未确认的内容暂存在本机 IndexedDB（`lumi-drafts`）。断线或重启后，可通过指向原机器的任一连接继续同步，确认保存后删除本机暂存。
- 新建会话的草稿和权限绑定到目标机器 ID。更换同一台机器的 SSH 别名后仍能使用原草稿。别名改指另一台机器时，命令栏把文字放进输入框。移除原机器的附件和引用、重新选择目标后，输入框保留正文，清空实例与目录选择，权限重置为“询问”。切换实例时保留已选权限，模型和推理强度使用新实例的默认值。
- 把会话行、标题栏或会话芯片拖到窗格左右边缘或缝隙即可并排打开或移动。拖到卡片中央交换两个已打开的会话或替换当前内容，拖到标题栏加为标签页，拖到输入框插入同机引用，拖到置顶区置顶。已挂载编辑器时，系统文件可以放到整个窗格上，远程会话只接收本机图片。
- 可见、聚焦、运行中和有待处理请求的窗格以及最近离开的 8 个窗格保持挂载。其余窗格离开视口 1.5 秒后卸载对话和输入框，退订会话。只要普通会话还在布局内，包括后台标签页和缩起的小窗，原生会话就保持加载。所有设备都关闭该会话后才开始计算空闲释放时间，默认两分钟。重新打开时自动恢复已有会话并加载可用工具。已释放的归档会话在浏览时只读取历史，取消归档或继续交谈时再恢复。布局、焦点、横向滚动和阅读锚点通过本机 lumid 的 `layout` 偏好按设备保存，防抖 500 ms。阅读旧页时按事件序号直接取页，用记录 ID 和像素偏移恢复位置。

## 命令栏与快捷键

- 用 Ctrl+K 或侧栏搜索按钮查找会话、请求和操作。每个会话占一行，命中消息时附上最相关的一句和命中条数。右侧预览匹配的消息和最近一次问答，点击其中一条会打开到那里。窗口窄于 800 像素时只显示列表。
- 按 Tab 或点“新建草稿”把文字带到输入框。已有草稿会保留。点“新建并发送”会沿用底栏显示的机器、实例、目录及新建会话的模型和权限设置。
- 标题在本地即时匹配。停止输入 100 毫秒后查历史，新结果到达前保留原来的列表。输入路径和 `@` 文件名时，等 100 毫秒再查磁盘。中文输入法组词期间不发出查询，按 Tab 或 Enter 确认目录时可等候当前查询完成。
- 排序依次是标题、操作、同一条消息里的全部词、分散在标题和各条消息里的词。同一档里，已搞定的靠后，你说过的话和改动的文件靠前，然后看最近活动。ID 只匹配开头，路径和机器名只匹配连续的文字。
- 一个汉字、日文假名或韩文字符就能查消息，其他文字至少两个字符。用空格分开多个词，顺序不限。`store` 能找到 `threadStore`。中文不必逐字记准，几个字挨得近也算命中，连着写的长句没有结果时会按历史里出现过的词拆开。离线或搜索失败的机器单独提示。
- 执行过的命令和变更的文件路径也能找到，打开后会展开对应操作并标出命中位置。命令输出和差异正文只在对话里显示，不参与搜索。
- 片段中的 Markdown 转为单行纯文本，再高亮搜索词。一行放不下时从命中处附近截起，链接和图片只显示标签或替代文字。
- Enter 或点击打开，Ctrl+Enter 或 Ctrl+点击并排打开，Shift+Enter 或 Shift+点击用画中画打开并留在搜索里，可以连开几个对照。长会话用 `thread.around` 直接取消息 ID 或事件序号附近的一页。目标行居中，底色在约 2 秒内淡出，搜索词保留高亮约 6 秒。
- Ctrl+F 或命令“在当前会话中搜索”在窗格右上角打开查找条，范围是本会话和分叉时继承的历史。从最新一处开始，Enter 或 ↑ 往前，Shift+Enter 或 ↓ 往后，Esc 关闭。
- 悬停用户消息可以看发送时间、复制或重新编辑。插入当前回合的消息上方有“引导”标记。移到回答下方左侧可复制、分叉或开侧聊。悬停时间可看精确时间和回合用时。
- 对话历史显示已保存的审批决定、拒绝理由及每道问题的回答。没有记录具体决定时显示“已处理”。
- Ctrl+Tab 按最近使用顺序切换，Shift+Tab 反向，松开 Ctrl 提交。本机按设备在 `recent` 偏好中最多保存 50 条记录，Ctrl+Tab 最多轮换最近访问的 8 个会话。Ctrl+1…8 聚焦指定窗格，Ctrl+9 聚焦最后一个，Ctrl+W 关闭，Ctrl+B 切换侧栏，Ctrl+. 按摘要回合号打断。Ctrl+\\ 进入分屏选择，确认前不改变布局。
- macOS 上除 Ctrl+Tab 和 Ctrl+Shift+Tab 外，带 Ctrl 的快捷键改用 ⌘。输入法组合期间禁用应用快捷键。
- F2 给正在使用的会话改名，窗格和画中画都可以。
- Ctrl+L 聚焦输入框。Ctrl+Shift+M、Ctrl+Shift+E、Ctrl+Shift+P 分别选择模型、推理强度和权限。Ctrl+Shift+D 选择工作目录，Ctrl+Shift+L 新建侧聊。
- 构建后执行 `node --test tests/commands.test.cjs` 可单独检查命令栏、消息搜索和 2,000 个会话下的响应耗时。设置 `LUMI_SCREENSHOTS=1` 生成命令栏、搜索、画中画对照、查找条、新建会话和最近会话的截图。

## 外观和阅读位置测试

在 `app` 目录构建后执行 `node --test tests/appearance.test.cjs`。测试在私有桌面配置中运行，不需要登录模型。它覆盖字体枚举与手动回退、重启保存、不同缩放档位、长回复换行、文件差异行号和复制、滚出视口后再返回，以及两栏变成一栏时的焦点。高分屏用例通过 Electron 启动参数模拟 175% 显示缩放，在应用放大到 150% 时验证向上滚动一个物理像素即可离开末尾。

## 大量会话的验收

在 `app/` 执行 `npm test` 会运行以下场景。桌面集成测试使用独立的本机账本。

| 场景 | 验证内容 |
| --- | --- |
| [2,000 个会话](tests/electron.test.cjs) | 三种密度逐帧滚到末尾，检查视口中线、长任务和挂载行数 |
| [分布在多个目录的 2,400 个会话](tests/library.test.cjs) | 虚拟项目选择器用键盘从列表头跳到末尾，再筛选到一个目录 |
| [20,000 个会话中的 16,000 个已搞定会话](tests/reminders.test.cjs) | 检查挂载数量，按来源名称定位子会话，确认查看后仍处于已搞定状态 |
| [20,000 条事件的对话](tests/electron.test.cjs) | 首次打开从尾部开始加载，向前翻页和跳到搜索结果时校验阅读位置 |
| [四路并发输出](tests/strip.test.cjs) | 四个固定宽度的窗格同时更新，逐帧检查是否仍跟随底部 |
| [极深和极宽的关系图](tests/map-layout.test.cjs) | 在内存中构造一条 12,000 层的修订链和 1,200 个原生代理，检查布局范围和卡片重叠 |
| [505 个会话的地图](tests/map.test.cjs) | 只挂载和读取视口附近的卡片，缩小后不再读取，关闭后窗格和阅读位置不变 |

[画中画测试](tests/pip.test.cjs)还检查 640 × 400 的窗口在 175% 缩放下能否点击小窗按钮和使用输入框。预览不建立完整对话订阅。重启客户端会还原小窗和小条的位置、草稿和阅读位置。[桌面小窗测试](tests/desk.test.cjs)检查拖出、缩起、快捷键、Lumi 最小化后的回复和审批，以及重启后的位置和草稿。[标签页测试](tests/tabs.test.cjs)检查标签不会压住窗口按钮或旁边的窗格。

2027-01-02 在 Windows 11、Electron 45.8.2 上运行了全部 325 项测试，均通过。以下测量值来自单独运行，包含逐帧等待时间。

- 2,000 个会话从列表顶部滚到底部，三种密度各采样 180 次。视口中线未出现空白，最多挂载 59 行，没有达到 50 ms 的长任务。
- 打开 16,000 个已搞定会话的归档页，等待两次动画帧回调共 42 ms，当时挂载 14 行。
- 打开包含 20,000 条事件的会话，首屏从第 19,501 条开始加载。点击到最新回复可见后再等一帧，共 53.7 ms。连续三次向前补页均保持原阅读位置。
- 四栏同时流式输出，第 95 百分位的帧间隔 11.0 ms，四栏始终贴底。2,000 个会话时打开命令栏用 23 ms，逐字筛选每次不超过 12 ms。

## 外壳与侧边栏初版验证（历史记录）

2026-12-29，Windows 11 x64，Node 25.2.1，Go 1.27.5，Electron 45.8.2。当时的初版在干净安装后通过了 `npm test` 的 11 项，包括 8 项协议、数据和导航逻辑单测，以及 3 项 Playwright `_electron` 端到端测试。未运行真实 AI 模型。当前测试还覆盖对话分页、跟随、拖放、输入框和命令栏等，以下数字仅描述初版。

1. 检查渲染隔离和 Windows 窗口控件，强制结束私有 lumid，观察“重连中”和“状态未知”，重启后验证旧会话状态变化和新会话增量。
2. 30 个会话、两条待办。验证两种审批结果都到达适配器、折叠徽标、方向键和回车、拖拽 MIME 与 ID、调整宽度、Ctrl+S 和左缘浮出。基线假适配器只回显，测试通过 Go `-overlay` 在临时构建中为它添加请求和决定回执，使用真实的总线、账本和 `request.resolve`。正式二进制未修改。
3. 2,000 个会话由 Go 夹具在私有账本中一次写入，真实 lumid 发送 index。验证 End 和 Home 后，预热 10 帧，用 180 次 rAF 把侧边栏从顶部滚到底部，共 63,456 CSS px。

| p50 | p95 | p99 | 最大 | ≥50 ms 长任务 | 视口中线空白 | 最多挂载行 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 6.9 ms | 7.6 ms | 8.4 ms | 8.4 ms | 0 | 0 | 55 |

帧时间为相邻 rAF 回调的 `performance.now()` 间隔，包含屏幕刷新等待。空白采样检查视口中点是否命中侧栏列表项。这是单次本机渲染测试，未测 GPU 实际呈现或连续触控板手势。

另做了以下独立检查。

- 测试本机冷启动、实例自定义色和减少动态效果。用 SSH 替身把标准输入输出转到第二个私有 lumid，验证两台机器同时收取各自的会话。单测逐字对照 Go 的远端 shell。未连真实 SSH 主机，未在 macOS 或 Linux 实机验收。
- 在 Vite 开发模式下确认热更新 CSS 后页面未重载。在 Windows 原生窗口中确认三个系统按钮显示在外框上。Playwright 页面截图只捕获网页层，不含系统按钮。
- 用接口分支 `6f912e8` 的临时 lumid 复测时间、改名、置顶、取消置顶、Delete 归档和取消归档，均通过。该分支在初版验收时尚未合并，现有主线已包含这些接口。

## 截图

| 场景 | 浅色 | 深色 |
| --- | --- | --- |
| 命令栏 | [commands-light.png](screenshots/commands-light.png) | [commands-dark.png](screenshots/commands-dark.png) |
| 项目和分叉 | [projects-light.png](screenshots/projects-light.png) | [projects-dark.png](screenshots/projects-dark.png) |
| 切换项目 | [project-switcher-light.png](screenshots/project-switcher-light.png) | [project-switcher-dark.png](screenshots/project-switcher-dark.png) |
| 跨项目任务组 | [task-groups-light.png](screenshots/task-groups-light.png) | [task-groups-dark.png](screenshots/task-groups-dark.png) |
| Agent 地图 | [map-light.png](screenshots/map-light.png) | [map-dark.png](screenshots/map-dark.png) |
| 画中画 | [floats-light.png](screenshots/floats-light.png) | [floats-dark.png](screenshots/floats-dark.png) |
| 缩在原地的小窗 | [folded-light.png](screenshots/folded-light.png) | [folded-dark.png](screenshots/folded-dark.png) |
| 移到桌面的小窗 | [desk-light.png](screenshots/desk-light.png) | [desk-dark.png](screenshots/desk-dark.png) |
| 标签页 | [tabs-light.png](screenshots/tabs-light.png) | [tabs-dark.png](screenshots/tabs-dark.png) |
| 左栏快捷操作 | [sidebar-actions-light.png](screenshots/sidebar-actions-light.png) | [sidebar-actions-dark.png](screenshots/sidebar-actions-dark.png) |
| 稍后处理 | [sidebar-snooze-light.png](screenshots/sidebar-snooze-light.png) | [sidebar-snooze-dark.png](screenshots/sidebar-snooze-dark.png) |
| 已搞定 | [archive-light.png](screenshots/archive-light.png) | [archive-dark.png](screenshots/archive-dark.png) |
| 找回同名子会话 | [archive-restored-light.png](screenshots/archive-restored-light.png) | [archive-restored-dark.png](screenshots/archive-restored-dark.png) |
| 用户消息 | [user-actions-light.png](screenshots/user-actions-light.png) | [user-actions-dark.png](screenshots/user-actions-dark.png) |
| 回答操作 | [turn-actions-light.png](screenshots/turn-actions-light.png) | [turn-actions-dark.png](screenshots/turn-actions-dark.png) |
| 搜索和预览 | [search-light.png](screenshots/search-light.png) | [search-dark.png](screenshots/search-dark.png) |
| 搜索时用画中画对照 | [search-compare-light.png](screenshots/search-compare-light.png) | [search-compare-dark.png](screenshots/search-compare-dark.png) |
| 在会话里查找 | [find-light.png](screenshots/find-light.png) | [find-dark.png](screenshots/find-dark.png) |
| 新建会话 | [commands-new-light.png](screenshots/commands-new-light.png) | [commands-new-dark.png](screenshots/commands-new-dark.png) |
| 最近会话 | [recent-light.png](screenshots/recent-light.png) | [recent-dark.png](screenshots/recent-dark.png) |
| 首屏 | [first-light.png](screenshots/first-light.png) | [first-dark.png](screenshots/first-dark.png) |
| 30 个会话和 2 条待办 | [threads-light.png](screenshots/threads-light.png) | [threads-dark.png](screenshots/threads-dark.png) |
| 折叠后从左缘浮出 | [peek-light.png](screenshots/peek-light.png) | [peek-dark.png](screenshots/peek-dark.png) |
| Markdown 对话 | [pane-light.png](screenshots/pane-light.png) | [pane-dark.png](screenshots/pane-dark.png) |
| 展开工具输出 | [pane-tools.png](screenshots/pane-tools.png) | — |
| 批准请求 | [pane-approval.png](screenshots/pane-approval.png) | — |
| 输入框与补全 | [composer-light.png](screenshots/composer-light.png) | [composer-dark.png](screenshots/composer-dark.png) |
| 新建会话输入框 | [composer-new-light.png](screenshots/composer-new-light.png) | [composer-new-dark.png](screenshots/composer-new-dark.png) |
| 权限选择 | [composer-permission-light.png](screenshots/composer-permission-light.png) | [composer-permission-dark.png](screenshots/composer-permission-dark.png) |
| 双窗格 | [strip-two-light.png](screenshots/strip-two-light.png) | [strip-two-dark.png](screenshots/strip-two-dark.png) |
| 三栏对照 | [strip-three-light.png](screenshots/strip-three-light.png) | [strip-three-dark.png](screenshots/strip-three-dark.png) |
| 会话关系 | [relations-light.png](screenshots/relations-light.png) | [relations-dark.png](screenshots/relations-dark.png) |
| 四窗格横向滚动 | [strip-four-light.png](screenshots/strip-four-light.png) | [strip-four-dark.png](screenshots/strip-four-dark.png) |
| 拖到缝隙插入 | [strip-insert-light.png](screenshots/strip-insert-light.png) | [strip-insert-dark.png](screenshots/strip-insert-dark.png) |
| 拖到卡片替换 | [strip-replace-light.png](screenshots/strip-replace-light.png) | [strip-replace-dark.png](screenshots/strip-replace-dark.png) |
| 外观设置 | [settings-appearance-light.png](screenshots/settings-appearance-light.png) | [settings-appearance-dark.png](screenshots/settings-appearance-dark.png) |
| 机器列表 | [settings-machines-light.png](screenshots/settings-machines-light.png) | [settings-machines-dark.png](screenshots/settings-machines-dark.png) |
| 机器设置 | [settings-machine-light.png](screenshots/settings-machine-light.png) | [settings-machine-dark.png](screenshots/settings-machine-dark.png) |

## 依赖和许可证

按 [package-lock.json](package-lock.json) 的 npm 包元数据核对，涵盖其他平台的可选依赖。Electron 使用[官方稳定版 45.8.2](https://releases.electronjs.org/release/v45.8.2)。发版时还需随包保留 Electron、Chromium 及各库的版权和许可文件。

| 直接依赖 | 版本 | 许可 |
| --- | --- | --- |
| react、react-dom | 19.3.1 | MIT |
| @tanstack/react-virtual | 3.15.5 | MIT |
| @codemirror/commands、@codemirror/state、@codemirror/view | 6.11.2、6.7.6、6.44.5 | MIT |
| markdown-it、shiki | 15.2.2、4.8.3 | MIT |
| lucide-react | 1.96.0 | ISC，源自 Feather 的图标另含 MIT |
| electron | 45.8.2 | MIT |
| vite | 7.3.8 | MIT |
| @vitejs/plugin-react-swc | 4.3.3 | MIT |
| typescript | 7.1.2 | Apache-2.0 |
| playwright | 1.66.1 | Apache-2.0 |
| @types/node、@types/react、@types/react-dom | 24.19.5、19.3.4、19.3.0 | MIT |

传递依赖按许可证列出。同一工具的平台包合并列示。

- MIT 包括 @tanstack/virtual-core 3.22.3、scheduler 0.28.0、csstype、@electron-internal/extract-zip、@electron/get、@types/estree、@rolldown/pluginutils、debug、env-paths、esbuild 和 @esbuild/*、fdir、fsevents、ms、nanoid、picomatch、postcss、progress、rollup 和 @rollup/rollup-*、tinyglobby、undici、undici-types。
- 编辑器相关 MIT 包括 @codemirror/language、@codemirror/streamparser、@lezer/common、@lezer/highlight、@lezer/lr、@marijn/find-cluster-break、crelt、style-mod、w3c-keyname。
- Markdown 和高亮相关 MIT 包括 @shikijs/*、@types/hast、@types/mdast、@types/unist、ccount、character-entities-html4、character-entities-legacy、comma-separated-tokens、dequal、devlop、hast-util-to-html、hast-util-whitespace、html-void-elements、linkify-it、mdast-util-to-hast、mdurl、micromark-util-*、oniguruma-parser、oniguruma-to-es、property-information、punycode.js、regex、regex-recursion、regex-utilities、space-separated-tokens、stringify-entities、trim-lines、uc.micro、unist-util-*、vfile、vfile-message、zwitch。
- Apache-2.0 包括 @swc/core、@swc/counter、@swc/types、@swc/core-linux-arm-gnueabihf、@typescript/typescript-*、playwright-core、sumchecker。其余 @swc/core-* 平台包为 Apache-2.0 AND MIT。
- ISC 包括 @ungap/structured-clone、picocolors 和 semver。argparse 为 PSF-2.0，entities 为 BSD-2-Clause，source-map-js 为 BSD-3-Clause，graceful-fs 为 BlueOak-1.0.0。

## 与草图的差异和待定项

- 默认 260 px 侧栏、6 px 实例点。Windows 给原生按钮留 32 px 渐变区，macOS 使用 hiddenInset。命令栏、设置页和三档密度已实现。
- 跨机器自动化测试通过本机连接访问独立的 fake 账本。远程草稿测试先给同一机器换别名，再把原别名改指另一台机器，检查附件引用和清空操作的去向，以及输入框和命令栏的发送目标与权限。
- 四路流式测试在 1820 × 720 的 Electron 窗口里同时显示四栏，以相邻 rAF 的实际间隔和长任务记录验收。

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
- `LUMI_HOME` 默认是用户目录下的 `.lumi`。`LUMI_REMOTES` 是逗号分隔的 SSH 主机名或 URI，例如 `ssh://lumi@127.0.0.1:2222,workbox`。远程需已安装 lumid。可用 `LUMI_SSH` 指定 SSH 程序。
- `test` 会重新构建、运行单元和 Electron 测试。设置 `LUMI_SCREENSHOTS=1` 时才会重写 [screenshots](screenshots/) 里的截图。测试使用独立临时目录，将默认实例和线程都明确设为 `fake`，并清空远程列表。手动开发时仅设置 `LUMI_FAKE=1` 会注册假适配器，仍需指定 `-H fake` 或配置默认实例。

## 目录

| 路径 | 内容 |
| --- | --- |
| [src/main](src/main/) | 窗口、preload、MessagePort、连接和协议客户端 |
| [src/shared](src/shared/) | 消息类型、index 更新、树形展开和状态文字 |
| [src/renderer](src/renderer/) | React 外壳、index store、虚拟树、窗格条带、对话和输入框 |
| [scripts](scripts/) | 构建 lumid、启动 Vite 和 Electron |
| [tests](tests/) | 协议、侧边栏单测，Go 账本夹具和 Playwright 测试 |
| [screenshots](screenshots/) | Windows 上的 1200 × 720 CSS px 页面截图 |

## 连接与状态

- `frames.ts` 按大端读取 u32 长度和通道，长度含通道、不含长度字段，范围 4 至 1,048,576。支持拆包、粘包和二进制通道。当前只消费通道 0 的 JSON。
- `transport.ts` 集中读取远程列表。本机用 Windows 命名管道或 Unix socket。非默认 Windows 目录用小写绝对路径的 SHA-256 前 8 字节作十六进制后缀。拨号失败时每次断线期间只发起一次 `serve --detach`。远程复用 Go 的 SSH 参数和数字版本选择脚本，通过标准输入输出通信。
- `client.ts` 完成协议 1 握手、ping/pong 和 30 秒收帧超时。断线后从 250 ms 起指数退避，上限 15 秒。每个命令使用随机 UUID。等待响应期间重连会重发同一份字节，最长等 120 秒。终端命令不重试，目标机器 ID 改变时废弃旧命令和游标。
- 每个 topic 独立保留游标。分页结束才发布完整快照，index 的两个数组分别合并。增量按序号替换摘要及其待办。线程 delta 按 UTF-8 字节偏移接受连续片段、丢弃重复片段。收到 reset 或发现缺口就清空该 topic 并无游标重订。重连时从最后完整游标续订，未完成文本前缀由服务端重放。
- preload 转交专用 MessagePort 和本机文件路径接口。主进程限定操作和参数。每台机器上线时，index store 通过 `status` 取得公开的实例信息和默认实例。渲染进程开启沙箱和上下文隔离，没有 Node API。index store 每帧最多通知一次，React 用 `useSyncExternalStore` 订阅。折叠只重算行数组，行键区分机器、区域和线程，固定行高 32 px，`scrollEndThreshold: 0`。

## 窗格条带

- 单击线程替换当前窗格，中键或 Ctrl/⌘+单击在右边插入。已打开的线程会直接获得焦点。用 Ctrl+Alt+←/→ 切换窗格，用 + 或 Ctrl/⌘+N 回到新建线程输入框。
- 自动宽度随窗口变化，最多两栏平分可视区。拖动缝隙调整左栏，双击让相邻两栏等宽。横向滚动可用触控板或 Shift+滚轮。
- 把线程行、标题栏或线程芯片拖到缝隙或条带两端即可插入或移动，拖到卡片中央替换内容，拖到输入框插入同机引用，拖到置顶区置顶。系统文件可以放到整个窗格上。
- 可见、聚焦、运行中和有待处理请求的窗格以及最近离开的 8 个窗格保持挂载。其余窗格离开视口 1.5 秒后卸载对话和输入框，退订线程。布局、焦点、横向滚动和阅读锚点通过本机 lumid 的 `layout` 偏好按设备保存，防抖 500 ms。阅读旧页时按事件序号直接取页，用记录 ID 和像素偏移恢复位置。

## 外壳与侧边栏初版验证

2026-12-29，Windows 11 x64，Node 25.2.1，Go 1.27.5，Electron 45.8.2。干净安装后 `npm test` 通过 11 项，包括 8 项协议、数据和导航逻辑单测，以及 3 项 Playwright `_electron` 端到端测试。没有运行真实 AI 模型。

1. 检查渲染隔离和 Windows 窗口控件，强制结束私有 lumid，观察“重连中”和“状态未知”，重启后验证旧线程状态变化和新线程增量。
2. 30 个线程、两条待办。验证两种审批结果都到达适配器、折叠徽标、方向键和回车、拖拽 MIME 与 ID、调整宽度、Ctrl+S 和左缘浮出。基线假适配器只回显，测试通过 Go `-overlay` 在临时构建中为它添加请求和决定回执，使用真实的总线、账本和 `request.resolve`。正式二进制未修改。
3. 2,000 个线程由 Go 夹具在私有账本中一次写入，真实 lumid 发送 index。验证 End 和 Home 后，预热 10 帧，用 180 次 rAF 把侧边栏从顶部滚到底部，共 63,456 CSS px。

| p50 | p95 | p99 | 最大 | ≥50 ms 长任务 | 视口中线空白 | 最多挂载行 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 6.9 ms | 7.6 ms | 8.4 ms | 8.4 ms | 0 | 0 | 55 |

帧时间为相邻 rAF 回调的 `performance.now()` 间隔，包含屏幕刷新等待。空白采样检查视口中点是否命中树行。这是单次本机渲染测试，未测 GPU 实际呈现或连续触控板手势。

另做了以下独立检查。

- 测试本机冷启动、实例自定义色和减少动态效果。用 SSH 替身把标准输入输出转到第二个私有 lumid，验证两台机器同时收取各自的线程。单测逐字对照 Go 的远端 shell。未连真实 SSH 主机，未在 macOS 或 Linux 实机验收。
- 在 Vite 开发模式下确认热更新 CSS 后页面未重载。在 Windows 原生窗口中确认三个系统按钮显示在外框上。Playwright 页面截图只捕获网页层，不含系统按钮。
- 用接口分支 `6f912e8` 的临时 lumid 复测时间、改名、置顶、取消置顶、Delete 归档和取消归档，均通过。未合并该分支。

## 截图

| 场景 | 浅色 | 深色 |
| --- | --- | --- |
| 首屏 | [first-light.png](screenshots/first-light.png) | [first-dark.png](screenshots/first-dark.png) |
| 30 个线程和 2 条待办 | [threads-light.png](screenshots/threads-light.png) | [threads-dark.png](screenshots/threads-dark.png) |
| 折叠后从左缘浮出 | [peek-light.png](screenshots/peek-light.png) | [peek-dark.png](screenshots/peek-dark.png) |
| 双窗格 | [strip-two-light.png](screenshots/strip-two-light.png) | [strip-two-dark.png](screenshots/strip-two-dark.png) |
| 四窗格横向滚动 | [strip-four-light.png](screenshots/strip-four-light.png) | [strip-four-dark.png](screenshots/strip-four-dark.png) |
| 拖到缝隙插入 | [strip-insert-light.png](screenshots/strip-insert-light.png) | [strip-insert-dark.png](screenshots/strip-insert-dark.png) |
| 拖到卡片替换 | [strip-replace-light.png](screenshots/strip-replace-light.png) | [strip-replace-dark.png](screenshots/strip-replace-dark.png) |

## 依赖和许可证

按 [package-lock.json](package-lock.json) 的 npm 包元数据核对，涵盖其他平台的可选依赖。Electron 使用[官方稳定版 45.8.2](https://releases.electronjs.org/release/v45.8.2)。发版时还需随包保留 Electron、Chromium 及各库的版权和许可文件。

| 直接依赖 | 版本 | 许可 |
| --- | --- | --- |
| react、react-dom | 19.3.1 | MIT |
| @tanstack/react-virtual | 3.15.5 | MIT |
| lucide-react | 1.96.0 | ISC，源自 Feather 的图标另含 MIT |
| electron | 45.8.2 | MIT |
| vite | 7.3.8 | MIT |
| @vitejs/plugin-react-swc | 4.3.3 | MIT |
| typescript | 7.1.2 | Apache-2.0 |
| playwright | 1.66.1 | Apache-2.0 |
| @types/node、@types/react、@types/react-dom | 24.19.5、19.3.4、19.3.0 | MIT |

传递依赖按许可证列出。同一工具的平台包合并列示。

- MIT 包括 @tanstack/virtual-core 3.22.3、scheduler 0.28.0、csstype、@electron-internal/extract-zip、@electron/get、@types/estree、@rolldown/pluginutils、debug、env-paths、esbuild 和 @esbuild/*、fdir、fsevents、ms、nanoid、picomatch、postcss、progress、rollup 和 @rollup/rollup-*、tinyglobby、undici、undici-types。
- Apache-2.0 包括 @swc/core、@swc/counter、@swc/types、@swc/core-linux-arm-gnueabihf、@typescript/typescript-*、playwright-core、sumchecker。其余 @swc/core-* 平台包为 Apache-2.0 AND MIT。
- ISC 包括 picocolors 和 semver。source-map-js 为 BSD-3-Clause，graceful-fs 为 BlueOak-1.0.0。

## 与草图的差异和待定项

- 默认 240 px 侧栏、6 px 实例点。Windows 给原生按钮留 32 px 渐变区，macOS 使用 hiddenInset。目前只做默认密度，未接设置、命令栏和终端。
- 跨机器测试用两份私有 fake 账本，通过本机连接替代 SSH。四路流式测试在 1820 × 720 的 Electron 窗口里同时显示四栏，以相邻 rAF 的实际间隔和长任务记录验收。

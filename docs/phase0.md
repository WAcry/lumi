# 阶段 0 实施计划：内核

2026-12-29。总体设计见 [harness-design.md](harness-design.md)，本文只写阶段 0 怎么做。两份冲突时以本文为准，并回头改总体设计。

原则：**能不做就不做，做就做简单。** 参考产品（T3 Code、Kettu、Alma、Orca）只在具体细节上翻看，不照搬它们的结构。

## 1. 目标

只有命令行，没有界面。过关标准（取自总体设计第 12 节）：

1. 在 Claude 线程里让它派一个 Codex 线程审查一次真实改动，Claude 被结果叫醒并总结。
2. Codex 线程派活后结束回合，不自己 `sleep`、不反复 `thread_read`。
3. 子线程干活时杀掉 lumid 再启动，线程间的消息不丢不重（用户输入的限制见 4.2），结果照常回到父线程。
4. 同样的流程在 SSH 远程机器上跑通（Linux）。暂时用本机 Docker 里的 sshbox 代替真实远程机器（9 节）。

## 2. 相对总体设计的改动

| 项 | 总体设计 | 阶段 0 的做法 | 理由 |
|---|---|---|---|
| 多路复用 | yamux | 自己的分帧，见 5.1 | TS 端不用移植 yamux；lumid 是唯一的大流量方，在发送端按优先级排队、终端输出积压时改发重绘，就不需要每路的流量窗口 |
| 线程 id | “机器 id/ULID” | `thr_` + ULID，机器 id 单独存一列 | ULID 本身跨机器唯一；前缀让模型和正则都能认出引用 |
| 给模型的常驻说明 | 未定 | 放在 Lumi MCP 服务的 `instructions` 和工具描述里；某个 harness 不读 MCP instructions 时，适配器再加进系统提示 | 两个 harness 一套机制，启动参数里不塞长文本 |
| Codex 的批准 | 显式设 `approvalsReviewer:"user"` | 不覆盖，沿用用户配置 | 用户在 Codex 里怎么配，在 Lumi 里就怎么用 |
| 配置文件 | 未定 | `~/.lumi/config.json` | 不加依赖；阶段 1 由界面编辑 |

## 3. 代码结构

一个 Go 模块 `github.com/WAcry/lumi`，一个程序 `lumid`。依赖尽量少：`modernc.org/sqlite`、官方 MCP Go SDK、`oklog/ulid`、PTY 和终端模拟器各一个、Windows 命名管道用 `Microsoft/go-winio`。命令行用标准库 `flag`。

```
cmd/lumid/            入口，子命令分发
internal/core/        共享契约：id、事件、适配器接口（已写好，改动要先说明理由）
internal/ledger/      SQLite 账本
internal/bus/         投递、唤醒、自动回传、授权、死锁、预算、重启恢复
internal/mcp/         五个工具
internal/loopback/    127.0.0.1 上的 HTTP 服务（hooks、Claude mod、MCP）
internal/daemon/      进程生命周期、配置、环境变量、把各部分接起来
internal/proto/       界面协议：分帧、握手、订阅、命令、心跳；服务端和客户端
internal/remote/      ssh 载体、远程安装
internal/cli/         命令行客户端
internal/adapter/claude/   PTY + 终端模拟 + Claude mod + HTTP hooks
internal/adapter/codex/    codex app-server（私有 Unix 套接字上的 WebSocket JSON-RPC）
internal/adapter/fake/     测试用的假适配器
```

数据目录 `~/.lumi`（`LUMI_HOME` 可覆盖）：`lumi.db`、`config.json`、`logs/`、`threads/<id>/`（适配器生成的文件）、`mod/<版本>/`（从程序里释放的 Claude mod）。本机 socket：Unix 是 `~/.lumi/lumid.sock`，Windows 是只允许当前用户的命名管道 `\\.\pipe\lumid-<用户名>`。

## 4. 总线语义

这是阶段 0 的核心，大部分测试应该落在这里，用假适配器跑。

### 4.1 线程

- 存储状态：`queued`（等并发名额）、`starting`、`idle`、`running`、`stopped`、`failed`。另有 `loaded` 表示进程在不在跑：在列表里和进程在跑是两回事。
- 显示状态由 lumid 算出来，用文字写：“在等 thr_x（Codex 审查）”“等你批准：Bash rm -rf build”“已暂停：自动唤醒次数用完”“出错：…”。
- 树：用户新建的线程是根。深度上限 2（根 → 子 → 孙）。总线为每棵树同时调度最多 6 个回合，超出的进 `queued`，有名额时自动启动。用户在原生终端直接发起的回合和 harness 自主回合不受这个上限约束，但会占用名额，推迟总线的后续调度。
- 阶段 0 不主动卸载空闲会话。现在符合条件的会话默认空闲 120 秒后卸载（`idleUnloadSeconds`，0 关闭），收到消息或 `thread.load` 时再加载。lumid 重启后只恢复有待办的线程。

### 4.2 消息

字段：id、发送方（线程 id、`user` 或 `lumi`）、接收方、正文、`needs_reply`、`urgent`、`reply_to`、`wake_group`、状态、结局、各状态时间。派活本身就是一条 `needs_reply` 的消息。

状态：`stored` → `delivering` → `in_context` → `settled`。

- **先落盘再投递。** 账本提交失败时总线停止，lumid 以非零码退出。重启从最后一次成功提交的状态恢复。投递前把状态改成 `delivering`，`Submit` 之后等适配器的 `EvInput` 带回这条消息的 id 才改成 `in_context`。
- **重启去重。** 阶段 0 以线程间消息恰好投递一次为目标。代理和 Lumi 的消息正文带 id（见 4.3），Codex 的普通用户输入用 `clientUserMessageId`。重启时对 `delivering` 消息调用 `Session.Contains(id)`，查到就算 `in_context`，查不到退回 `stored` 重投。
  - Claude 的普通用户输入不带 Lumi 消息 id。若 lumid 在 Claude 接受输入后、账本提交确认前崩溃，重启后可能再投一次。
  - 命令和经 PTY 投递的输入用本地回执核对。回执仍是 `pending` 时就报错，不自动重投。
- **何时投递。**
  - 用户的消息：立即投递。对方在跑回合时排队，回合结束后投；它和代理消息分开投，因为两者在 harness 里的身份不同。
  - 代理消息：等对方空闲。对方变空闲或空闲时来了新消息，等 1.5 秒再投，期间来的消息一起投，最多等 5 秒。
  - `urgent`：对方忙就用 `Steer` 插入当前回合，空闲就立即投。
- **用户按了 Esc 之后**（回合结局 `interrupted`），代理消息只排队不投，直到用户再说话。
- **带着未读消息不能结束。** 回合结束时还有可投递的未读消息，就跳过防抖立即投，开始下一回合。预算或唤醒组挡住的消息不计入。

### 4.3 投递格式

代理和 Lumi 发的消息，正文外面包一层来源标记，多条依次排列：

```
<lumi-message id="msg_…" from="thr_…" from-name="reviewer" harness="codex" model="gpt-6.3-astra" kind="reply" reply-to="msg_…">
正文
</lumi-message>
```

`kind` 取 `task`、`message`、`reply`、`note`（Lumi 自己的提示）。用户的消息不包，原样作为用户输入。

### 4.4 自动回传和唤醒

- **回合正常结束时**，如果这个线程没有可投递的未读消息，自己也没有未了结的 `needs_reply` 请求，就把发给它、已经 `in_context`、还没了结的 `needs_reply` 请求全部了结，回复正文是这一回合最后一句话（`EvTurnCompleted.Text`），作为 `reply` 投回各请求方。线程显式 `thread_send(reply_to=…)` 过的请求已经了结，不重复回传。
- **线程自己还有未了结的请求时**，这次结束算“在等”，不回传。
- **回合出错或被打断。** 已进入上下文的 `needs_reply` 请求仍是 `in_context`，等用户重试或停止线程。出错时线程进“等你处理”。
- **线程被停止**：发给它的未了结请求结局记为 `stopped`；请求方如果不是发起停止的一方，就投一条 `note` 通知它。
- **`wake: each`（默认）**：回复按 4.2 的代理消息规则投，1.5 秒内先后到达的会合并成一次唤醒。
- **`wake: all`**：同一个父线程在同一回合里用 `all` 派出的任务算一组（`wake_group`），父回合结束时封组。封组且组里全部了结后才能投，`urgent` 也不能提前投。
- **兄弟提醒**：一条回复投给父线程时，如果父线程还有别的子线程在跑，就在后面附一句 `note`：“thr_b（名字）、thr_c 仍在运行。这个结果会改变它们的前提吗？需要就转发。”

### 4.5 死锁和预算

- **等待图。** 只看空闲、未被打断且无需用户介入的线程。边 A → B 表示 A 发给 B 的 `needs_reply` 请求已经进入 B 的上下文，尚未了结。等用户批准或回答的请求直接进“等你处理”，用户不入图。
- **死锁。** 按强连通分量识别等待环。叫醒分量里离根最近的线程（同样近就选请求最早的），投一条 `note`，写明谁在等它、回复时用 `reply_to=…`。成员相同的分量只叫醒一次，再次出现就放进“等你处理”。
- **自动唤醒预算**：每棵树记一个数，收到 `EvInput` 确认后，代理和 Lumi 发起的投递每批加一，用户在这棵树里任何地方说话就清零。达到上限（默认 30，可配置）就暂停这棵树的代理投递，消息照存，放进“等你处理”。在途投递不预占预算，收到确认时可能超出上限。

### 4.6 授权：引用即授权

- 父子之间、用户和任何线程之间，天然可以互相读写。
- 收到过某个线程的消息，就可以回复它。
- 消息正文里出现 `thr_…`，并且发送方自己能访问那个线程时，接收方投递后获得读写它的权限。用户在输入里写线程 id 也一样。
- `thread_list` 只列：父线程、自己的子线程、获得授权的线程。

### 4.7 重启恢复

lumid 启动时：

1. 崩溃时在 `starting` 或 `running` 的线程，标记为“被重启打断”，恢复会话，投一条 `note`：“lumid 重启了，你上一回合被打断，请继续。”这条计入预算，并和待投消息合并投递。
2. `delivering` 的消息按 4.2 用 `Contains` 判定。
3. 发给已停止线程的未了结请求，按 4.4 了结。
4. 其余线程不恢复，有消息时再恢复。

## 5. 界面协议

本机 socket 和经 SSH 运行的 `lumid attach` 的 stdio 都提供双向字节流，以后加 WebSocket。

### 5.1 分帧

每帧：4 字节大端长度（不含自身）+ 4 字节通道号 + 载荷。通道 0 是控制通道，载荷是一条 JSON；其他通道由控制命令打开（比如终端），载荷是原始字节。发送端两级队列，控制帧永远优先；单帧上限 1 MiB。

### 5.2 握手

客户端先发 `{"t":"hello","protocol":[1,1],"client":"lumid-cli/0.1.0","device":"<设备 id>"}`，服务端回 `{"t":"welcome","protocol":1,"server":"0.1.0","machine":{"id":…,"name":…,"os":…,"arch":…}}`。没有交集就回错误并断开。

### 5.3 命令

`{"t":"cmd","id":"<客户端生成>","op":"thread.create","args":{…}}` → `{"t":"res","id":…,"ok":true,"result":{…}}` 或 `{"t":"res","id":…,"ok":false,"error":{"code":…,"message":…,"layer":"connection|lumid|adapter|harness"}}`。阶段 0 的命令中，除 `term.*` 外，lumid 按 id 去重并保存结果 24 小时，断线后客户端可以原样重发。`thread.interrupt` 必须带上客户端看到的 `turn` 号，只打断正在运行的这个回合。`request.resolve` 只接受仍待处理的请求 id。

阶段 0 的命令：`thread.create`、`thread.send`、`thread.stop`、`thread.interrupt`、`request.resolve`、`budget.reset`、`term.open`、`term.resize`、`term.close`、`status`。

### 5.4 订阅

- `{"t":"sub","topic":"index"|"thread/<id>","gen":3,"since":<序号或省略>}`。每个话题有自己的递增序号。每次订阅必须指定新的整数 `gen`，客户端只接收与当前订阅匹配的帧。
- `since` 在账本里还有，就从那里补发 `{"t":"ev","topic":…,"gen":3,"seq":…,"ev":{…}}`。没带或太旧，就先发 `{"t":"snapshot","topic":…,"gen":3,"seq":…,"data":{…}}`，再接着发实时事件。
- `index` 的内容：所有线程的摘要和“等你处理”列表。`thread/<id>` 的内容：这个线程的事件。线程摘要带 `turn` 号，线程快照在 `turn` 为 0 时省略该字段。两种快照均按 `more:true` 分页，客户端依次拼接数组。索引只保留请求的标题和详情预览，完整请求见线程话题。单条事件超限时只截断线上展示内容，并标 `truncated:true`。
- 流式文本不进账本，单独发 `{"t":"delta","topic":…,"gen":3,"item":…,"off":…,"text":…}`，lumid 合并约 25 毫秒再发。偏移等于已有长度就追加，小于就忽略，大于就重新订阅。
- 每个订阅有有界队列，满了就发 `{"t":"reset","topic":…,"gen":3}` 并取消订阅，客户端重新订阅拿快照。适配器和总线永远不等客户端。

### 5.5 终端

`term.open` 返回一个只在当前连接有效的通道号。终端命令不去重，重连后用新命令 id 重新打开。每个通道独立排队写入按键，输入队列满时关闭该通道并向客户端发送带 `channel` 的错误。lumid 先在这个通道上发重绘字节，再发实时输出；客户端在同一通道上写的字节就是按键。积压超过 256 KiB 时丢掉积压，改发一次重绘。

### 5.6 心跳

lumid 每 10 秒发 `{"t":"ping"}`，客户端回 `{"t":"pong"}`；任一方 30 秒没收到对方任何帧就断开。断开期间客户端把线程状态显示为“未知”。

## 6. 五个工具

MCP 服务在 loopback 上，每个线程一个 URL，路径里的密钥决定调用者是谁。

| 工具 | 参数 | 返回 |
|---|---|---|
| `thread_spawn` | `task`（必填）、`harness`（`claude`、`codex` 或实例 id，默认和自己相同）、`model`、`effort`、`cwd`（默认和自己相同）、`name`（短名，最多保留 100 个字符）、`wake`（`each`/`all`） | 线程 id，加一句“结果会叫醒你。没有别的事就结束回合，不要等，也不要轮询。” |
| `thread_send` | `to`、`message`（最多 256 KiB）、`needs_reply`、`urgent`、`reply_to` | 消息 id 和状态；`needs_reply` 时附同样的提醒 |
| `thread_read` | `thread`、`mode`：`status`、`last`、`new`（默认，从自己上次读到的位置起，只含文字和工具调用标题，超过 8 KB 截断并说明）、`item`（单条详情，配 `item`） | 对应内容；读运行中的线程时注明“仍在运行” |
| `thread_list` | 无 | 能联系的线程：id、名字、harness、模型、显示状态 |
| `thread_stop` | `thread`、`reason` | 停止它和它的后代；只能停自己的后代 |

同一线程连续 4 次用相同参数调用同一个工具，返回里附一句提醒，不拦截。

MCP `instructions`（两个 harness 共用，英文，短）要写清：`<lumi-message>` 来自其他线程而不是用户；派活或提问后结束回合，结果会叫醒你，不要等也不要轮询；被派了任务时，结束回合时的最后一句话会自动交回；发现会改变任务前提的事要主动报告；几次工具调用能查清的事自己做，不要派线程；转发时给已验证的事实和失败原因，不要转发完整方案。

## 7. 适配器要点

### 7.1 Claude

- 启动：`claude --session-id <uuid>`（新建）或 `--resume <uuid>`，加 `--plugin-dir <mod>`、`--settings <本线程的 hooks>`、`--mcp-config <lumi 服务>`，默认加 `--disallowedTools Agent Workflow`（实例可以保留原生子代理）。阶段 0 只按需加 `--model`，沿用用户的权限模式。现在明确选择模型、推理强度或权限时才分别加 `--model`、`--effort` 或 `--permission-mode`。不用 `--setting-sources`、`--strict-mcp-config`，保留用户的设置和 MCP。
- PTY：Windows 用 ConPTY，Unix 用 openpty。PTY 输出喂给 Go 写的终端模拟器，用来生成重绘、识别对话框；同时原样转发给终端订阅者。
- Claude mod（JS，嵌在程序里，启动时释放到 `~/.lumi/mod/<版本>/`）：用 `$.http.fetch` 长轮询 lumid 拿命令，把 `turn.start`、`turn.step` 的文本块、`turn.complete`、`session.state`、工具调用和用量发回来。用 `session.append` 确认输入已写入会话。普通提交也接受 `prompt.submit` 的成功返回。
- 投递：用户的话用 `$.prompt.submit({text, asUser:true})`；代理和 Lumi 的话不带 `asUser`；`Steer` 用 `wait:false`。用户按 Esc 后 mod 的提交会被拒绝，这时用户的话改走 PTY 粘贴。
- hooks（HTTP，`--settings` 传入）：`PermissionRequest` 挂起到用户答复；`PreToolUse` 遇到 `AskUserQuestion` 时用 `updatedInput.answers` 回答；`Interrupt`、`Stop`、`StopFailure`、`Notification`、`PreCompact`/`PostCompact`。不用 `SessionStart`：它只支持 command 类型，而 mod 的 `session.start` 已经能报告就绪。
- 信任对话框：在屏幕上识别出来后发 `EvRequest{Kind: trust}`；用户同意时，确认光标在“Yes”上再按回车，按完对照屏幕确认。
- `Contains` 先查本地回执，再用 mod 的 `$.session.messages({as:"api"})` 找消息 id。
- 环境变量由 lumid 传入，适配器加 `LUMI_BRIDGE` 和 `CLAUDE_CODE_DISABLE_AGENT_VIEW=1`，实例指定配置目录时还设 `CLAUDE_CONFIG_DIR`。

### 7.2 Codex

- 同一实例的线程共用一个私有的 `codex app-server`，进程退出就重启并恢复线程。阶段 0 走 stdio，现在通过私有 Unix 套接字上的 WebSocket 交换 JSON-RPC。
- `thread/start` 和 `thread/resume` 设 `thread_unload_delay_secs=0`，由总线统一计时。默认设 `features.multi_agent_v2=false` 和 `agents.enabled=false`（实例保留原生子代理时都不设）。接入 Lumi MCP 时追加 `mcp_servers.lumi.url=<本线程 URL>` 和 `mcp_servers.lumi.default_tools_approval_mode="approve"`，保留用户已有的 MCP 服务。指定推理强度时设 `model_reasoning_effort`。线程不要用 `ephemeral`，否则不能恢复。
- 投递：用户的话是 `turn/start` 的普通 `input`；代理和 Lumi 的话是 `input:[]` 加 `toolOutput{namespace:"lumi", kind:"delegation", output}`；`Steer` 就是在回合进行中调 `turn/start`。
- 批准和提问是服务端发来的请求，转成 `EvRequest`，`Resolve` 时回复。
- `Contains` 先查命令回执，普通输入用 `thread/read` 读出条目后找消息 id。
- 有激活的 goal 时 Codex 会自己开回合，发 `EvTurnStarted{Origin: self}`。

### 7.3 两者共同

- 环境变量：lumid 从别的 harness 会话里启动时（开发和测试时就是这样），要清掉会话级变量，只清这些，用户的配置（`ANTHROPIC_*`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME` 等）一律保留：`CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_SESSION_ATTENDED`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CODE_CHILD_NOTES_DIR`、`CLAUDE_CODE_TASK_LIST_ID`、`CLAUDE_CODE_EXECPATH`、`CLAUDE_PID`、`CLAUDE_EFFORT`、`CLAUDE_AGENT_SDK_VERSION`，以及 Codex 给子进程设的会话级变量（实现时在 Codex 的 shell 里列一遍再定）和 `T3CODE_*`。名单放在一处，带注释。
- 适配器只把 harness 的东西翻译成 `core.Event`，不做任何投递决定。
- 构造函数：`claude.New(home string) core.Adapter`、`codex.New(home string) core.Adapter`，`home` 是数据目录。lumid 按 `Instance.Harness` 选适配器。

## 8. 命令行

阶段 0 的客户端就是 `lumid` 本身。所有客户端命令都接受 `--host <ssh 主机>`，这时经 `ssh 主机 ~/.lumi/bin/<版本>/lumid attach` 连远程，本机和远程走同一套协议。

```
lumid serve [--detach]          运行后台服务
lumid attach                    把 stdio 接到本机 lumid，没在跑就先启动它（给 ssh 用）
lumid status                    版本、机器、连接、线程数
lumid new [-H claude|codex|实例] [-C 目录] [-m 模型] "任务"   新建根线程，打印 id
lumid ls                        线程树和显示状态
lumid send <线程> "文字"        以用户身份发消息
lumid log <线程> [-f]           打印事件，-f 跟随（含流式文本）
lumid term <线程>               接管原生终端，Ctrl+] 退出
lumid inbox                     “等你处理”列表
lumid allow|deny <请求> [理由]  答复批准
lumid answer <请求> <答案>…     回答提问
lumid interrupt|stop <线程>
lumid budget reset <线程>
lumid remote install <主机>     上传并安装到远程
```

## 9. 远程

- `lumid remote install 主机`：`ssh 主机 uname -sm` 判断系统和架构；把对应的交叉编译产物经 ssh 的 stdin 上传到 `~/.lumi/bin/<版本>/lumid.tmp`，校验 sha256，再改名；已存在且哈希相同就跳过；远程已有更新的版本就保留。不依赖 scp。
- 交叉编译：`scripts/dist` 产出 Linux、macOS、Windows × amd64、arm64，`CGO_ENABLED=0`。
- ssh 参数：`-T -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -o ClearAllForwardings=yes -o ForwardAgent=no`。不读也不改用户的 ssh 配置。
- `attach` 在远程启动 lumid 时要脱离 ssh 会话（Unix 用 `setsid`），断开 ssh 后 lumid 继续跑。
- **lumid 的环境要和用户登录时一样。** ssh 执行远程命令用的是非登录 shell，PATH 里往往没有 `~/.local/bin`（Claude 的安装位置），`.bashrc` 里设的变量也读不到（已在 sshbox 里实测）。所以 `attach` 在 Unix 上启动 lumid 时，经用户的 shell 启动：`"$SHELL" -lic 'exec "$0" serve --detach' <lumid 路径>`，没有 `$SHELL` 时退回 `/bin/sh -lc`。Windows 上直接启动。
- **测试用的远程机器**：`scripts/sshbox` 是一个 Docker 容器，地址 `ssh://lumi@127.0.0.1:2222`，见其中的 README。`--host` 要接受 `ssh://用户@主机:端口` 这种写法，原样交给 ssh。
- 远程的 claude 和 codex 由用户自己安装、登录。

## 10. 测试

- **单元测试**：总线用假适配器覆盖第 4 节的每一条，包括重启恢复（假适配器的 `Contains` 可以设定结果）、`wake: all`、死锁、预算、授权。协议覆盖分帧、握手、命令去重、补发和快照、`reset`、心跳超时。
- **真机测试**：build tag `e2e`，需要本机装好 claude 和 codex。每个适配器有自己的冒烟测试：启动、投递、流式、批准、提问、打断、恢复、`Contains`。用便宜的模型。
- **过关脚本**：`scripts/gate0/` 下每条过关标准一个脚本，在临时 git 仓库里跑，输出通过或失败和账本里的证据。
- 测试里起的 lumid 用临时的 `LUMI_HOME`，不碰 `~/.lumi`。

## 11. 分工

| 任务 | 内容 | 执行 |
|---|---|---|
| A 内核 | 第 3 节里除适配器外的全部，加假适配器和单元测试 | astra，独立 worktree |
| B Claude 适配器 | `internal/adapter/claude` 和它的真机测试 | astra，独立 worktree |
| C Codex 适配器 | `internal/adapter/codex` 和它的真机测试 | astra，独立 worktree |
| D 集成 | 合并 A、B、C，跑过关脚本，本机和远程 | astra |
| E 审查 | 一次按代码审，一次按本文的语义审 | astra 和 Opus 各一 |

A、B、C 并行，共同的约定只有 `internal/core`。要改 `internal/core` 的，在结果里写明改了什么、为什么，由我决定是否采纳。

## 12. 适配器实测结果（2026-12-29，Claude Code 2.1.358、Codex 0.180.0，Windows）

**Claude**

- PTY 启动的会话，记录里的 `entrypoint` 是 `cli`，按官方客户端计量。
- 第一回合如果由 mod 提交，Claude 看不到 MCP 服务的 instructions；要等有原生输入或调用过工具，才注入 `mcp_instructions_delta`。所以适配器用 `--append-system-prompt` 传入常驻说明。调用过工具后说明会重复出现一次（约 300 token），可以接受，比在内核里按 harness 分支处理简单。
- mod 等 lumi 的 MCP 连上后才报告就绪，所以第一回合就能用 Lumi 的工具。
- 代理消息在模型看来是“The lumi plugin sent a message”；`asUser:true` 的提交以原文进入上下文，记录里仍注明来自插件。用户按 Esc 后，mod 的两种提交都被拒绝，用户的话改走 PTY 粘贴，已验证可用。
- 输入是否进入上下文，以 mod 的 `session.append` 为准。`UserPromptSubmit` 触发得太早，之后仍可能被别的 hook 拦下。
- `Contains` 读 `$.session.messages({as:"api"})`：普通读法看不到回合中插入的消息。只覆盖最近 4096 条。
- 权限请求挂起 190 秒后答复仍然生效，更长的没测。拒绝时要明确告诉模型“用户拒绝了”再附理由，只给理由时 Haiku 会误以为是命令执行失败。
- mod 提交不能带图片，阶段 1 另找办法。
- 断开后重连拿到的重绘，与原屏幕及强制 resize 后重画的结果一致。

**Codex**

- Codex 会读 MCP 服务的 instructions（作为 lumi 工具组的说明），不需要覆盖用户的 `developerInstructions`。
- `mcp_servers.lumi.url` 这种点号覆盖是追加，用户原有的 MCP 服务照常可用。
- 输入是否进入上下文，以 `item/completed` 为准。用户消息的标记放在 `clientUserMessageId` 里，正文保持原样。
- 刚建好、还没有输入的线程不会落盘，这时 app-server 被杀就无法恢复。适配器建线程后主动读一次空历史让它落盘。
- app-server 被杀时，进行中的回合记为 `interrupted`，已进入上下文的输入仍在。
- 本机用户配置是 `approvalPolicy=never`、完全访问，所以平时不会出现批准请求。拒绝批准时协议里没有可以附理由的字段。

**由此定下的两点**

- `Submit` 可能阻塞到 harness 确认输入为止（插话时要等到下一个工具边界），总线不能在消费事件的协程里调用它（已写进 `core`）。
- 阶段 0 实测中，Claude 的普通用户输入不带 Lumi 消息 id，`Contains` 查不到。提交后到确认落账约有 100 毫秒，期间崩溃可能重投一次。命令和 PTY 输入的回执处理见 4.2。

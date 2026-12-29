# 阶段 1 输入框调研 · 能力发现与引用投递

2026-12-29，Windows 11，Claude Code 2.1.358，codex-cli 0.180.0。本报告只提接口草案。Lumi 基线为 `bca7e07` 的[总体设计](../harness-design.md)和[阶段 0 §7、§12](../phase0.md)。

## 先定发送语义

- **Claude 分三条路。** 普通文本走 `$.prompt.submit`。用户明确执行的 skill 或命令走 `$.command.run`。带文件或图片的普通消息走空闲 PTY 原生输入，或用随 mod 发布的附件 skill（实验 E，尚未集成）。把 `/name` 塞进 `prompt.submit` 会被拒绝，`asUser:true` 也不会展开 `@file`。
- **Codex 保留完整可读的 `text`，再加结构项。** Skill 用 `skill`，图片用 `localImage`，普通文件保留路径。`mention` 可选中 MCP **服务器**、App 或插件。具体工具名仍要写进正文，两端都不能把“提到”解释成“立即执行”。
- **新建页允许部分结果。** 文件、线程、Codex skills 可以先列。Claude 的准确命令表和两端的实时工具表要等目标会话。补全不启动额外会话，也不另起 MCP 进程。Codex 查工具要同时给 `threadId` 和 `serverName`。

### 证据和计时口径

- 下文 `CC L…` 指由本机交互式 `claude --plugin-dir <mod>` 生成的 `<mod>/.claude-plugin/types/claude-code/index.d.ts`，SHA-256 前 12 位 `445084B85861`。可按[生成方式](https://code.claude.com/docs/en/plugins/mods/create)复查。[Mods API](https://code.claude.com/docs/en/plugins/mods/api) 和[类型索引](https://code.claude.com/docs/en/plugins/mods/reference)是滚动文档。
- Codex 路径相对 [`codex-rs/`](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs)。本机 `C:\git\agent\codex` 的 HEAD 为 `966b4b198f`，下文全部按 `rust-v0.180.0`（`cc8ab2ea56`）读，可用 `git -c safe.directory=* show rust-v0.180.0:codex-rs/<文件>` 复核。
- 耗时为本机小样本，除注明外单位为 ms。Claude 在 mod 内用 `$.clock.now()` 差值，0 表示低于计时分辨率，另算 PTY 冷启动。Codex 从发出 stdio RPC 到收到对应响应，另算进程和握手。数据不含 SSH 和界面渲染时间，不能推断大项目表现。末节列出实验边界。

## 1. Skill

| 入口 | 来源、cwd 与启动前可用性 | 延迟 | 发送 | 证据 |
| --- | --- | --- | --- | --- |
| Claude 新建页 | 读实例下的技能、旧命令和启用插件的元数据，按 cwd 生成候选表。显示名称、说明、来源、是否待确认 | 5 个小 Markdown 枚举加读取 1.26–1.88，未计 YAML 和插件解析 | 暂存选择，启动后比对实际命令名和可见性 | [Skills](https://code.claude.com/docs/en/skills)、[插件清单](https://code.claude.com/docs/en/plugins/manifest-reference) |
| Claude 已启动 | `await $.command.list()` 得 `{name,description,source,plugin?}[]`，按当前会话。配合 `command.describe` 和下文的来源信息 | 约 1.03–1.19 秒拿到首批，列表本身 0–5 | `$.command.run({command:"plugin:review",args:"检查这次修改"})`。PTY 等价输入为行首 `/plugin:review 检查这次修改` | CC L2409–2474、2510–2539、2616–2622、4405–4429，实验 A–E |
| Codex | 实例的 app-server 初始化后即可 `skills/list {"cwds":["C:\\repo"],"forceReload":false}`，可批量，无需 `thread/start` | 启动到 initialize 响应 130–266，8 项首查 12.1、再查 3.1、强制刷新 11.1 | `turn/start.input` 同时放正文与 `{"type":"skill","name":"review","path":"C:\\repo\\.agents\\skills\\review\\SKILL.md"}` | [参数和返回][cx-skill]、[元数据][cx-meta]、[实现][cx-catalog]、[TUI 提交][cx-submit] |

### 位置与过滤

**Claude**，默认路径如下。实例的 `CLAUDE_CONFIG_DIR`、启动参数和组织策略优先，勿写死当前登录用户的目录。

- 个人 `~/.claude/skills/<目录>/SKILL.md`，项目从 cwd 到仓库根各层 `.claude/skills/…`。子树技能可能在首次读写子目录文件后才加载。还可能来自 `--add-dir`、关联 worktree 主检出目录回退、内置技能或账号同步。手工扫描不要把所有子目录、`synced/` 下的缓存一律当作已启用。
- 托管层为[系统管理目录](https://code.claude.com/docs/en/managed-settings)下的 `.claude/skills/…`。管理目录在 Windows 为 `C:\Program Files\ClaudeCode`，Linux 为 `/etc/claude-code`，macOS 为 `/Library/Application Support/ClaudeCode`。同名一般按托管、个人、项目的顺序，skill 优先于同名旧命令。插件可通过根 `SKILL.md`、`skills/` 或清单路径提供，优先保留 `plugin:skill` 全名。只列启用的插件，`claude plugin list --json` 可辅助定位安装项，不能替代会话清单。[命名及冲突规则](https://code.claude.com/docs/en/skills#how-a-skill-gets-its-command-name)
- 优先读 frontmatter `name`、`description`、`argument-hint`，无名时用目录名。`user-invocable: false` 应隐藏，`disable-model-invocation: true` 仍可手动调用，考虑 `skillOverrides`、`paths` 和加载条件。只读元数据，不执行动态命令。**实测 `$.command.list()` 仍列出隐藏项**。用透传 `on("command.describe",…)` 缓存 `command`、`isHidden`、`argumentHint`，保留 `next(e)` 结果，按可见性过滤。这个事件可能早于 `session.start`，先本地记录，等桥就绪再报。
- 没有独立的 `$.skill.list()`。`source` 只有 `builtin/plugin/user/mcp`，项目 skill 和旧命令都可能是 `user`，同一插件也可提供自定义 JS 命令。用 `const {context} = await $.session.usage({breakdown:"summary"})`，读 `context.breakdown?.skills?.skillFrontmatter` 可补 `name/source/pluginName`。它是给模型的列表，实测缺手动专用技能、含隐藏技能。`plugin.register` 的 `provides.skills` 和 `provides.commands` 也可辅助判断。`$` 只展示已识别且可手动执行的技能，未能分类的可见项放 `/`。CC L3093–3135、3952–3973、11654–11715、17236–17251、18619–18627、19058。

**Codex**，按[实际加载根][cx-roots]、[配置层][cx-config-layers]、[系统缓存][cx-sys]及[插件目录][cx-plugin-roots]处理。

- 个人 `~/.agents/skills`，兼容旧 `$CODEX_HOME/skills`（通常 `~/.codex/skills`）。内置缓存 `$CODEX_HOME/skills/.system`。项目从 cwd 到项目根各层 `.agents/skills`，另有项目配置层的 `.codex/skills`。信任、仓库边界、实例选择和额外根影响结果。
- 管理员使用系统配置目录下的 `skills`，Unix 为 `/etc/codex/skills`，Windows 为 `%ProgramData%\OpenAI\Codex\skills`。MDM、enterprise managed 等层不各自产生技能目录。插件用清单指定根或默认 `skills/`，还可能有迁移的旧命令。不要从磁盘位置猜当前插件版本。
- `data[]` 按 `cwd` 分组，每组有 `skills[]` 和 `errors[]`。保留 `name/path/scope/enabled/pluginId`，显示 `interface.displayName`、`interface.shortDescription`、`shortDescription` 或 `description`。过滤 `enabled:false`。`scope` 为 `user/repo/system/admin`，插件归属另看 `pluginId`。`cwds` 空时用服务端 cwd，Lumi 应显式传绝对路径。`forceReload:true` 会清技能及插件缓存。收到 `skills/changed` 后按实例失效。查询不带线程，所以仍需考虑具体线程禁用的插件。[字段转换][cx-fields]、[通知][cx-notify]、[线程覆盖][cx-turn]

### `$` 到底表示什么

Codex 会扫描正文的 `$name` 或 `[$name](路径)`，并能识别 `skill://`、`app://`、`plugin://`、`mcp://` 等目标。裸名支持 ASCII 字母、数字、`_`、`-`、`:`，跳过 `$PATH`、`$HOME` 等常见变量。主机技能按路径先选，裸名须只有一个启用匹配且与 connector slug 不冲突。TUI 还会把选中的 App 转成结构项。**不能靠 `$工具名` 点名任意 MCP 工具。** [解析][cx-mentions]、[变量与字符规则][cx-chars]、[消歧][cx-select]、[加载指令][cx-inject]

建议保留用户可见的 `$review` 和任务正文，另带原样返回的绝对 `path`。按路径去重，允许同时选多个。不要用显示名拼路径。旧路径失效时同名裸词也可能被屏蔽，应先提示重选。扩展的[另一条解析路径][cx-ext-select]也认部分指向 skill 的 `mention`，主机用专用 `skill` 最稳妥。

Claude 没有相同的 `$` 语法。将明确点选的单个 skill 置于可见命令位置，其余输入作参数。只在正文提及时可写“请使用 skill `review` …”，实际调用取决于模型和技能权限。终端支持[在开头串联最多六个符合条件的 skill](https://code.claude.com/docs/en/skills#stack-several-skills-in-one-message)，共享尾部参数，fork 等情况会截断。未验证 `$.command.run` 的串联等价性，建议第一版限制为一个显式调用，别拆成多个回合。

## 2. Slash 命令

| 入口 | 从哪里列、cwd 与时机 | 延迟 | 怎样执行或排除 | 证据 |
| --- | --- | --- | --- | --- |
| Claude | 内置和 bundled skill 用版本化候选表，新建页叠加技能、`~/.claude/commands/**/*.md`、项目 `.claude/commands/`、插件的 `commands/` 与清单。会话内用同一份 `command.list`，含 mod 注册项及 MCP prompts | 静态表内存查，未单测。文件与运行时清单同 §1 | 明确的命令走 `command.run`，无前导斜杠。原生 PTY 要保留 `/`。旧文件 `commands/sub/legacy.md` 对应 `/sub:legacy` | [命令表](https://code.claude.com/docs/en/commands)、[旧命令](https://code.claude.com/docs/en/skills)、CC L2550–2577、4405–4429 |
| Codex | 0.180.0 没有通用 slash list/run RPC。内置在 TUI 枚举中，按特性、场景过滤，另有模型 service tier 命令。新建页可列 Lumi 自己实现的子集 | 内存查，未单测。实际操作另计 | 映射成专用 RPC 或 Lumi 动作。`turn/start` 的 `"/compact"` 只是用户文本。`command/exec` 是进程执行 | [枚举与说明][cx-slash]、[过滤][cx-popup]、[分发][cx-dispatch]、[用户输入映射][cx-input-map]、[RPC 表][cx-rpc] |

- Claude 的 `/help`、`/theme`、`/status`、`/skills`、`/mcp`、`/plugin` 等会显示对话框或管理面板。可打开 Lumi 原生终端交互，普通聊天视图别承诺能拿到文本。`/compact` 会改变上下文，`/clear`、`/resume`、`/rewind`、`/exit` 还影响会话身份、历史或进程，交给线程生命周期操作。显式执行前核对来源，项目同名技能可能覆盖内置命令。
- `$.command.run` 排队等空闲，在会话启动或回合正等待的 hook 里调用会被拒绝。命令可能返回 `{text,context}` 或 `{}`，可能不产生模型回合。Stop 后先等真实输入恢复。MCP **prompt** 可能列为 `probe:test_prompt (MCP)`，官方另支持终端 `/mcp__probe__test_prompt`。未验证带显示后缀的名字可直接交给 `command.run`，建议这类项先走终端。[MCP prompts](https://code.claude.com/docs/en/mcp)、[中断规则](https://code.claude.com/docs/en/plugins/mods/api)
- Codex 的 `/theme`、`/keymap`、`/vim`、`/statusline`、`/mention`、`/copy`、`/status`、`/skills` 是本地界面或选择器。`/compact` → `thread/compact/start`，`/review` → `review/start` 并补齐 target，`/rename` → `thread/name/set`，`/fork` → `thread/fork`，`/new`、`/resume` 走 Lumi 自己的线程操作。`/init` 由 TUI 展开提示词。此版目录未发现加载 `~/.codex/prompts/*.md` 或 `/prompts:name` 的分支，旧插件命令可能已[迁移成技能][cx-plugin-roots]，以 `skills/list` 为准。若需要自定义模板，可由 Lumi 展开后再提交。

## 3. MCP 服务器与工具

| 入口 | 从哪里列、cwd 与时机 | 延迟 | 如何引用 | 证据 |
| --- | --- | --- | --- | --- |
| Claude 新建页 | 读下列实例、项目、托管、插件配置和同作用域的最后快照。配置通常只知道服务器，不能确认在线工具 | 2 个小 JSON 读取解析 0.15–0.34，未计插件遍历 | 显示为待确认，启动后复核 | [作用域与优先级](https://code.claude.com/docs/en/mcp#scope-hierarchy-and-precedence)、[托管目录](https://code.claude.com/docs/en/managed-settings) |
| Claude 已启动 | `$.state.get({plugin:"engine",key:"servers"})` 与 `$.tool.list()`，按会话。用 `session.usage` 的本地 summary 补服务器归属 | 状态两项合计 0–3，工具列表 0–5，summary 4–8。MCP 握手另计 | 正文“请使用 MCP 工具 `mcp__probe__test_tool` …”。取列表中的完整名字 | CC L4294–4307、4942–4962、7355–7417、21496–21517，实验 F |
| Codex 新建页 | `config/read {cwd,includeLayers:false,excludeOrigins:true}` 取 `config.mcp_servers` 键及启用标志，另取 `plugin/installed {cwds:[cwd]}`。只在需要时用本地 `plugin/read` 查 `plugin.mcpServers` | 配置 2.9–3.3，空插件目录 4.0–6.1。读单插件未测，远端市场可能联网 | 仅作候选，启动后才知道线程覆盖、运行时注册和工具 | [配置][cx-config]、[插件清单][cx-installed]、[插件详情][cx-plugin-info] |
| Codex 已启动 | 收集 `mcpServer/startupStatus/updated`，按原生线程、名称、环境逐个问 `mcpServerStatus/list` | 本地 stdio 启动 88，ready 后 1.3 / 0.6 / 0.4。未就绪可能等待或失败 | `mention.path="mcp://probe"` 选服务器，正文另写 `probe` 上的 `test_tool` | [通知][cx-mcp-update]、[请求响应][cx-mcp]、[解析][cx-mcp-ref]、[上游测试][cx-mcp-test] |
| Codex App | `app/installed {forceRefresh:false}` 取已提交的 connector 快照，有会话时带 `threadId`。无 cwd 参数，线程前是实例视图 | 空快照 1.6–1.9。`app/list` 还可能访问网络 | `{"type":"mention","name":"Calendar","path":"app://<connector-id>"}`，正文仍说明意图 | [App 类型][cx-app]、[快照实现][cx-app-snap]、[App 解析][cx-app-ref] |

### Claude 的发现顺序

1. 未启动时看 `~/.claude.json` 中用户级 `mcpServers` 和 `projects[项目路径].mcpServers`，项目 `.mcp.json`，插件 `.mcp.json` 或 `plugin.json.mcpServers`，实例 `--mcp-config`，托管 `managed-mcp.json` 和 `managedMcpServers`。区分项目私有 local 和共享 project，前者不在 `.claude/settings.local.json`。常规交互式同名 local 优先于 project，再到 user，插件和 claude.ai connector 还会按端点去重。托管策略、禁用、信任和批准、在线连接器都会改变结果。不要执行配置里的命令或 headers helper。`claude mcp list --help` 明说会对获准服务做健康检查，不适合补全。
2. 运行时读取 `(await $.state.get({plugin:"engine",key:"servers"})).value`，项为 `{name,scope,state}`，可能为 `undefined`。状态包括 `pending/connected/failed/needs-auth/disabled`。同法可读 `plugins`。用字面量注册 `on("state.set",{plugin:"engine",key:"servers"},…)`，透传事件并在变化后重新读。不要因首批为空判定没有工具。
3. 取 `(await $.tool.list()).filter(t=>t.mcp)` 的 `name/description`。在 `(await $.session.usage({breakdown:"summary"})).context.breakdown?.mcpTools` 按完整 `name` 联接 `serverName/isLoaded`。延迟加载的工具可以出现在表里。缺匹配时保留完整名和未知归属，插件名、标点规范化及双下划线会使拆名不可靠。`full` 会发 token 计数请求，避免用于补全。清单不保证权限、连通性或有参数 schema。CC L2995–3013、3956–3958、18619–18627、21405–21423。
4. 不逐个 `$.mcp.connect`，它可主动建立连接。当前 mod 只为自身 `lumi` 的就绪调用它（`internal/adapter/claude/mod/hooks/register.js:37–47`）。`$.mcp.call`、`$.tool.call` 是实际执行，不能用来提及或试探。`@server:protocol://…` 引用的是资源，`/mcp__…` 调用的是 prompt。[MCP](https://code.claude.com/docs/en/mcp)、CC L3784–3842。

### Codex 怎样避免重复启动

复用托管该线程的 app-server，将通知里的 **Codex 原生线程 ID** 和 **服务器名** 一起传入。若通知给出非空 `environmentId`，将它一并传回。无进度通知时只用已知名称补查，例如本线程的 `lumi`、配置和已启用插件里的服务器。未观察到的运行时服务可能漏列。

```json
{"method":"mcpServerStatus/list","id":7,"params":{"threadId":"<native-id>","serverName":"probe","detail":"toolsAndAuthOnly"}}
```

- [分支入口][cx-status]在 `threadId` 与 `serverName` 齐全时走[线程自己的连接][cx-status-reuse]。这条路仍可能等待所选连接、读取认证状态或刷新已变化的配置。建议就绪后再读。[`toolsAndAuthOnly` 跳过资源及资源模板][cx-light]。观察 `data[].{name,environmentId,runtimeStatus,pluginId,tools,toolsError,authStatus}`，`tools` 是字典，保留原始 `tool.name` 和 `description`。处理 `nextCursor`，空集、失败和未知分开。原始响应含 `httpUrl` 等敏感字段，尤其 Lumi URL 带线程密钥，禁止透传、落库或打日志。
- **只带 `threadId` 仍可能重复启动。** 未指定服务的默认 `full` 查询，以及缺少线程的查询，都不保证复用。即便 `toolsAndAuthOnly`，批量查询也只对[可复用且匹配的注册][cx-status-match]采用快照。剩余服务器会走[新建 `McpConnectionSet`、`previous:None` 和 `Eager`][cx-status-fresh]。不要为补全调用无目标的 list、`config/mcpServer/reload`、`codex mcp` 探活或单独的 MCP client。冷态缺失时返回部分结果。`app/installed` 也应关掉 `forceRefresh`。
- `mcp://` 后面的**整串**会成为回合所需服务器名。`mcp://probe/test_tool` 会查找名为 `probe/test_tool` 的服务。普通服务器用 `{"type":"mention","name":"probe","path":"mcp://probe"}` 加正文“请用 MCP 服务器 `probe` 的 `test_tool` …”，也支持正文链接 `[$probe](mcp://probe)`。这可让回合等显式依赖启动，不能强制调用，特殊隔离会话还有例外。若不同环境有同名服务，协议的这个字符串没有环境字段，保留歧义提示。
- `app://` 仅给已知 connector ID，优先过滤 `enabled && callable`，不要把服务器名当 ID。`plugin://<config-name>` 是整个插件。`mcpServer/tool/call` 会执行工具。`skill` 和 `mention` 在[生成模型消息][cx-content]时均不会直接变成正文，所以要单独保留任务与工具名。

## 4. 文件、图片和线程

### 文件

| 能力 | 从哪里列、cwd 与时机 | 延迟 | 怎样提交、实际效果 | 证据 |
| --- | --- | --- | --- | --- |
| 两端普通文件 | 由目标机器的 lumid 做 cwd 文件索引，线程前可用。Git 可用 `git ls-files -co --exclude-standard -z`，非仓库用有界遍历。Codex 还可用 `fuzzyFileSearch {query,roots:[cwd],cancellationToken}` | 本工作树 96 路径启动 Git 加枚举 43.8–49.4。Codex 小目录 7 命中 29.5–30.3 | 只为选中的文件生成宿主机路径。目录、文本、图片分型 | [搜索协议][cx-file]、[实现][cx-file-impl] |
| Claude 文件 | 上述索引。mod 无须逐键读目录 | 命中缓存后本地过滤，未单测。现有 PTY 粘贴到 Enter 固定再等 200 | `prompt.submit` 只传文本。空闲 PTY 输入 `看 @src/a.ts @"with space.txt"`，或 skill 参数里带 `@path`，可自动展开。`@a.ts#L10-20` 可指定行段 | [官方工作流](https://code.claude.com/docs/en/common-workflows)、CC L13913–13947、14221–14245，实验 A–E |
| Codex 文件 | 同上，线程前可查 | 与路径搜索相同 | 正文写 `src/a.ts` 或 `"with space.txt"`，需要内容就明确请求读取。没有通用 file 附件或文件 mention。`text_elements` 仅是显示区间，内层 `byteRange` 为 UTF-8 字节偏移 | [输入联合][cx-input]、[区间][cx-span]、[TUI 替换][cx-file-text]、[内容转换][cx-content] |

### 图片

| 能力 | 从哪里列、cwd 与时机 | 延迟 | 怎样提交、实际效果 | 证据 |
| --- | --- | --- | --- | --- |
| Claude 图片 | 文件选择器、拖放、剪贴板，线程前即可暂存到目标机 | 另加上传、解码和目录读取，未测大图 | mod 的 `text` 不注入图。写成可读 PNG 再经 PTY `@"sample pic.png"` 或 `command.run` 的 skill 参数，实测请求中有图片字节。普通 mod 文本可写“请用 Read 读取图片 `sample pic.png` 并描述”，但不能保证它会读 | CC L4229–4240、14221–14303、16768–16779，实验 A–E |
| Codex 图片 | 同上，目标机本地路径 | 另加传输、读取、缩放或转码 | `{"type":"localImage","path":"C:\\repo\\shot.png"}`。也有 `image` 引用。只写路径或 `@path` 无此效果。读取或解码失败可能只留下错误文本 | [TUI 文件分流][cx-file-route]、[读取][cx-local-img]、[处理][cx-image-encode]、[内容转换][cx-content] |

**Claude 的限制。** `@` 由引擎处理，可能部分读取、跳过已读未变文件或只给 PDF 引用。`CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`、拒读规则、文件过大或不可读都可能阻止展开。引擎直接附件不会触发普通 `PreToolUse`。可观察 `prompt.mention` 的 `next(e)` 结果和 `session.append` 的 `door:"attachment"` 事件，不能只靠普通消息回显判断。`$.prompt.media` 读已存在的附件，`PromptSubmitAttachment` 是宿主机给的描述，不接受任意图片字节。[读取与限制](https://code.claude.com/docs/en/common-workflows)、CC L13964–13999。

**普通消息附图的两种选择。** 最贴近用户输入的是 PTY，须确保空闲、无对话框、无用户草稿、独占写入并拒绝 ESC。现有 `bridge.go:122–136` 已将 bracketed paste 和 Enter 分两次发送。另一种已验证的路径是随 Lumi mod 提供 `skills/attach/SKILL.md`，前言设 `disable-model-invocation: true`，正文仅 `$ARGUMENTS`，由 `$.command.run({command:"lumi:attach",args:'描述 @"sample pic.png"'})` 触发。需扩展 `internal/adapter/claude/claude.go:22–46` 的嵌入及释放清单。它会在原生历史里留下插件命令、技能目录和展开后的提示词，改变来源与显示。若用户本来就在调用别的 skill，直接把路径附在该 skill 的参数中。避免暗中把普通插话改成命令。

### 线程

| 能力 | 从哪里列、cwd 与时机 | 延迟 | 怎样提交、实际效果 | 证据 |
| --- | --- | --- | --- | --- |
| Lumi 线程 | 复用目标 lumid 的 `index.threads` 或 `Bus.List(User)`。新建页也可，按机器和可见性过滤，不限 cwd | 已订阅时本地筛选，无额外 harness 请求 | 两端正文保留完整 `thr_…`，可附标题。不转成 Claude 的原生会话或 Codex 的 `mention`。投递确认后按现有规则授权 | `internal/proto/README.md:44–50`、`internal/bus/wait.go:114–125`、`internal/core/ids.go:30–31`、`internal/bus/bus.go:391–417` |

## 5. 建议的 lumid 接口（待定）

在[现有控制协议](../../internal/proto/README.md)中增加只读 `caps.list`。由连接选机器，新建页传 `instance + cwd`，已有线程传 `thread`，由 lumid 解析实例、实际 cwd 和原生 ID，拒绝矛盾参数。`q`、`kinds`、`limit`、`cursor` 只影响返回页。下例是新建页的部分结果。

```json
{"t":"cmd","id":"q17","op":"caps.list","args":{"instance":"codex","cwd":"C:\\repo","kinds":["skill","server","tool"],"q":"probe","limit":30}}
```

```json
{
  "t":"res","id":"q17","ok":true,
  "result":{
    "revision":"r12","partial":true,"nextCursor":null,
    "items":[
      {"id":"s1","kind":"skill","name":"probe-review","description":"检查改动","scope":"repo","source":"skills/list","state":"available"},
      {"id":"m1","kind":"server","name":"probe","source":"config/read","state":"configured"}
    ],
    "pending":[{"kind":"tool","reason":"needs_session"}]
  }
}
```

- `kind` 还可为 `command/file/thread/app`。命令另给 `action`（例如 `run/terminal/lumi`），工具带 `serverId`、原名和说明。按来源返回 `available/configured/loading/stale/disabled/failed`，失败附脱敏原因，缺少数据不能伪装为空表。前端用 `revision` 拒绝过期响应，实时更新可发失效通知再拉。
- 缓存按机器、实例及其配置版本、规范化 cwd 隔离，运行时表再分原生线程和环境。首屏立即回缓存，按需后台刷新，输入过滤走内存。文件搜索取消前一个查询，配置变动、会话恢复或插件变更使相关缓存失效。`caps.list` 单独走只读分支，避免现在普通命令的 24 小时结果落库和逐键阻塞（`internal/proto/server.go:230–278`）。按页控制在 1 MiB 帧内。
- Codex 当前实例无会话时会主动关进程，操作串行并暂存通知。若新建页要原生补全，建议复用同一实例的初始化逻辑，加短空闲保活或一次合并拉取，缓存命中不再开进程。限制查询时限，给提交、批准、中断让路，别把慢服务查询放进逐键路径。Claude 复用 mod 的 poll/event 通道，增加只读目录请求，不走 `Submit` 或其输入确认。`internal/adapter/codex/adapter.go:37–92,127–146`、`process.go:37–77,106–139`、`internal/adapter/claude/bridge.go:25–48,246–260`。

### 芯片是有顺序的输入，不能只存显示文本

`thread.create` 的 `task` 和 `thread.send` 的 `message` 保持兼容。可协商增加 `parts`，以 `parts` 替代旧字符串字段，由服务端解析引用，生成可读正文并将必要绑定随消息持久化。旧端不支持时明确提示降级，避免静默丢图。命令应是独立的用户意图，只有点选或明确确认的命令才会触发。

```json
{
  "t":"cmd","id":"send18","op":"thread.send",
  "args":{"to":"thr_01ARZ3NDEKTSV4RRFFQ69G5FAV","revision":"r13","parts":[
    {"kind":"skill","id":"s1"},
    {"kind":"text","text":" 检查 "},
    {"kind":"file","id":"f1"},
    {"kind":"text","text":"，参考 "},
    {"kind":"thread","id":"thr_01ARZ3NDEKTSV4RRFFQ69G5FAW"},
    {"kind":"text","text":"，使用 "},
    {"kind":"tool","id":"t1"},
    {"kind":"image","blob":"b1"}
  ]}
}
```

例如在两端各自选中对应的技能和工具后，适配器可以得到以下结果。ID 和路径仅作示例。

```json
{
  "method":"turn/start","id":19,
  "params":{"threadId":"<native-id>","clientUserMessageId":"<msg-id>","input":[
    {"type":"text","text":"$probe-review 检查 src/a.ts，参考 thr_01ARZ3NDEKTSV4RRFFQ69G5FAW，使用 MCP 服务器 probe 的 test_tool。"},
    {"type":"skill","name":"probe-review","path":"C:\\repo\\.agents\\skills\\probe-review\\SKILL.md"},
    {"type":"mention","name":"probe","path":"mcp://probe"},
    {"type":"localImage","path":"C:\\repo\\shot.png"}
  ]}
}
```

```js
await $.command.run({
  command: "probe-review",
  args: "检查 @src/a.ts ，参考 thr_01ARZ3NDEKTSV4RRFFQ69G5FAW，使用 mcp__probe__test_tool，附图 @shot.png"
})
```

实现时有四个边界。

1. 由 lumid 在目标实例校验 `id`，按用户选择保存稳定绑定（skill 路径或命令及来源、工具原名和服务器、文件路径、blob 所有权等）。重启后不能只剩进程内 ID。去重只作用于附加结构项。正文保留用户顺序及线程 ID，授权只看实际用户输入，不扫描能力描述、展开的技能或附件。非用户消息仍用原来带来源的投递格式。
2. 从 `internal/bus/bus.go:189–209,253–277` 到 `internal/ledger/ledger.go:56–72`、`internal/bus/delivery.go:210–244`、`internal/core/adapter.go:89–99` 目前只传字符串。建议在这条路径保留 parts 和恢复所需的绑定。用户图片按目标机独立上传、返回 blob ID，私有目录中用随机、保留扩展名的名称，避免引号和控制字符。检查格式、大小及路径可读性，覆盖排队、重试及恢复窗口后清理。不要把大块 base64 塞进现有 256 KiB 消息或控制帧。
3. Codex 保留 `clientUserMessageId` 和 `item/completed` 确认，不动代理的 `toolOutput`。Claude 现有 `session.append` 按来源和文本包含匹配，命令会变成 `<command-name>`、`<command-args>` 等行，`command.run` 甚至可先返回 `{}`。需要单独关联命令、参数、来源与在途投递，区分本地输出和进入模型上下文的确认。不能把展开的提示词又记成第二条用户消息。现有 mod 也未上报 `door:"attachment"`，想标记附件成功需增加观测。恢复中无法确认已执行的有副作用命令时，不要自动再执行。
4. 插话沿用原支持范围。Claude `wait:false` 不能保证原生附件或命令语义，明确排到空闲或仅发路径提示，区别“已附加”和“请读取”。命令或附件无法投递时给出明确状态，不用终端盲重发。参见 `internal/adapter/claude/mod/hooks/register.js:11–34,68–76`、`bridge.go:186–206,246–260`、`internal/adapter/codex/adapter.go:232–268`、`events.go:141–150,199–217`、`internal/bus/delivery.go:337–370`。

## 6. 验证记录与尚未确认的范围

**Claude** 用隔离的 `CLAUDE_CONFIG_DIR`、空工作目录加测试文件、临时 `--plugin-dir` 和仅本次使用的 `--strict-mcp-config`。ConPTY 交互运行 `--model haiku`，`ANTHROPIC_BASE_URL` 指向本地回环测试端点，返回固定 SSE。仅检查该目录 `projects/*/*.jsonl`、mod 事件和本轮实际发出的 Messages 请求，不以回答作证。五个合成对话回合，另一次入口拒绝，未调用线上模型。测试限制不应带入正式实例。

| 实验 | 输入及路径 | 原生记录与本轮请求 |
| --- | --- | --- |
| A | `$.prompt.submit({text:"Answer OK @a.txt @a.png",asUser:true})` | `origin=plugin`，可见原文，JSONL 无 `attachment.type=file`，请求无文件标记或图片 |
| B | 同上改为 `/lumiprobe MOD @b.txt @b.png` | 宿主检查拒绝开头的 `/`，提示调用 `$.command.run`，未开回合 |
| C | PTY 发送 `ESC[200~`、`Answer OK @c.txt @c.png @"with space.txt"`、`ESC[201~`，约 260 ms 后 Enter | `composer`，JSONL 第 7–9 行为两个文本文件和 PNG。请求有两个文件的独特标记及 `image` 块 |
| D | 同一会话 PTY `/lumiprobe PTY @d.txt @d.png`，再用 `$.command.run({command:"lumiprobe",args:"CMD @e.txt @e.png"})` | 两个独立回合，命令来源分别为 `composer/plugin`。JSONL 第 41–42、54–55 行各一文一图，请求分别包含展开的 `LUMI_SKILL_EXPANDED_PTY` 和 `LUMI_SKILL_EXPANDED_CMD` 及对应附件 |
| E | 新会话，插件内 `capsprobe:attach`，正文仅 `$ARGUMENTS`，用 `command.run` 传 `Describe @a.txt @"sample pic.png"` | JSONL 第 10–11 行含图文。请求中有正文标记及 `image/png`。C、D、E 四次的 base64 解码均逐字节等于所选 PNG |
| F | 不发消息，仅接入声明一个工具、一个 prompt 的本地 HTTP MCP，读取三次目录 | 首批 `pending`、工具为空，`state.set` 后 `connected`，后续出现 `mcp__probe__test_tool` 和 `probe:test_prompt (MCP)`。同一会话只观察到一次初始化及一次 `tools/list`。`command.describe` 标出的隐藏项仍在 `command.list` 中 |

**Codex** 用临时 `CODEX_HOME`、`gpt-6-luna`、`low`，未调用 `turn/start`。按顺序 initialize、initialized、查技能、配置和文件，此时测试 stdio MCP 尚未启动。创建一个临时线程，收到 starting、ready，按原生线程和服务器名定向查三次，三次均为 `connected`、工具 `test_tool`。进程日志只有一个 PID、一次 initialize 和一次 tools/list。另测空插件与 App 快照，未增加进程。实验行号仅用于说明本次取证，临时目录和原始记录在核对后清理。Codex 投递结论来自对应版本源码和上游测试代码，未生成真实模型回合的 rollout。

**边界。** 已证明在上述条件下 Claude 发出了图片字节，未验证真实模型如何解读、工作区外的临时路径、超大图、远端 SSH、复杂转义、策略限制或忙碌时提交。托管策略、云端插件与登录连接器未做现场测试。文件扫描数据是 Python 枚举读取和 Git 子进程耗时，不是 lumid 性能指标。未测试所有内置命令的面板和执行结果，也未改动适配器或用户的 harness 配置。

[cx-skill]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/plugin.rs#L21-L36
[cx-meta]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/plugin.rs#L461-L499
[cx-catalog]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/catalog_processor.rs#L562-L648
[cx-submit]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/chatwidget/input_submission.rs#L412-L496
[cx-roots]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/ext/skills/src/host_roots.rs#L102-L258
[cx-config-layers]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/config/src/loader/mod.rs#L197-L207
[cx-sys]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/skills/src/lib.rs#L62-L76
[cx-plugin-roots]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core-plugins/src/loader.rs#L1087-L1138
[cx-fields]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/catalog_processor.rs#L22-L68
[cx-notify]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/common.rs#L2179
[cx-turn]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L187-L199
[cx-mentions]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/skills/src/mentions.rs#L39-L171
[cx-select]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/skills/src/selection.rs#L35-L198
[cx-inject]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/session/turn.rs#L1483-L1533
[cx-ext-select]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/ext/skills/src/selection.rs#L22-L89
[cx-slash]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/slash_command.rs#L12-L172
[cx-popup]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/bottom_pane/slash_commands.rs#L13-L134
[cx-dispatch]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/chatwidget/slash_dispatch.rs#L405-L681
[cx-input-map]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/turn_processor.rs#L778-L812
[cx-rpc]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/common.rs#L604-L1746
[cx-config]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/config.rs#L392-L414
[cx-installed]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/plugin.rs#L132-L197
[cx-plugin-info]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/plugin.rs#L765-L777
[cx-mcp-update]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/bespoke_event_handling.rs#L216-L244
[cx-mcp]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/mcp.rs#L51-L126
[cx-mcp-ref]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/session/turn.rs#L1333-L1380
[cx-mcp-test]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/tests/suite/plugins.rs#L2428-L2456
[cx-app]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/apps.rs#L12-L64
[cx-app-snap]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/apps_processor/installed.rs#L36-L111
[cx-app-ref]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/plugins/mentions.rs#L41-L98
[cx-status]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/mcp_processor.rs#L440-L591
[cx-status-reuse]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/codex-mcp/src/runtime/status.rs#L23-L68
[cx-status-match]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/codex-mcp/src/runtime/status.rs#L70-L127
[cx-status-fresh]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/codex-mcp/src/mcp/mod.rs#L584-L657
[cx-content]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/user-input/src/resolved_user_input.rs#L258-L334
[cx-file]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/common.rs#L2085-L2112
[cx-file-impl]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/fuzzy_file_search.rs#L22-L67
[cx-input]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L491-L558
[cx-span]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L392-L427
[cx-file-text]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/bottom_pane/chat_composer.rs#L2936-L2955
[cx-file-route]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/tui/src/bottom_pane/chat_composer.rs#L2641-L2669
[cx-local-img]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/user-input/src/resolved_user_input.rs#L98-L116
[cx-image-encode]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/protocol/src/models.rs#L2075-L2115
[cx-light]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/codex-mcp/src/mcp/mod.rs#L881-L914
[cx-chars]: https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/skills/src/mentions.rs#L232-L252

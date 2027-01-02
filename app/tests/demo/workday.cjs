// A day of work across six directories, written to resemble real sessions.
// Several conversations share vocabulary on purpose, so finding one by search
// takes more than a unique keyword.
const claude = { Instance: 'claude', Model: 'opus-5.6', Effort: 'xhigh' }
const codex = { Instance: 'codex', Model: 'gpt-6.2-sol', Effort: 'ultra' }
const haiku = { Instance: 'claude', Model: 'haiku-5.5', Effort: 'low' }
const lumi = 'C:/git/lumi', shop = 'C:/work/storefront', api = 'C:/work/orders-api', notes = 'C:/work/notes'
const diff = '@@ -12,7 +12,9 @@\n export function place(layout, size) {\n-  const x = layout.width - size.width\n+  const free = columns(layout, size)\n+  const x = free.at(-1) ?? layout.width - size.width\n   return { x, y: 50 }\n }'

module.exports = [
  { Key: 'pip', Name: '画中画支持多个窗口', Cwd: lumi, ...claude, Ago: '4m', Pinned: true, Tokens: 182000, Talk: [
    ['u', '现在画中画只能开一个，还总是出现在右边。我想同时盯着三四个会话，帮我想想怎么设计。'],
    ['r', '先确认浮窗的状态放在哪里，再决定是否和窗格共用一套布局。'],
    ['sh', 'rg -n "lumi-preview" src/renderer', 'src/renderer/strip/Strip.tsx:61\nsrc/renderer/map/ConversationMap.tsx:112'],
    ['a', '浮窗现在是 `Strip` 里的一个局部状态，所以只能有一个，也不会保存。\n\n我建议把它放进布局，和窗格并列：\n\n- **窗格**：占一栏，完整阅读和输入。\n- **画中画**：浮在上面，实时更新，可以有多个。\n- **缩起**：停在原处，只留一枚小条。\n\n同一个会话只会出现在其中一处，来回切换时阅读位置和草稿都跟着走。'],
    ['u', '可以。默认位置怎么放？别挡住输入框。'],
    ['sh', 'npm test -- layout', '✓ 23 项通过'],
    ['w', 'src/renderer/strip/layout.ts', diff],
    ['a', '默认从右上角往下排，排满一列再往左。这样挡住的是较早的内容，输入框和最新回复始终露在外面。拖动时会吸附到边缘和其他浮窗，缩放窗口后仍贴着原来的那一侧。'],
  ] },
  { Key: 'pip-review', Name: '审查浮窗布局', Cwd: lumi, ...codex, Ago: '6m', Parent: 'pip', Talk: [
    ['from:pip', '审查 src/renderer/strip/layout.ts 的改动，重点看重启恢复和窗口变小时会不会丢窗格。'],
    ['sh', 'git diff HEAD~1 -- src/renderer/strip/layout.ts', '+ 84 - 31'],
    ['a', '发现 2 个问题。\n\n1. `restore` 没有给缺失的 `floats` 兜底，旧布局会让整个工作区打不开。\n2. 窗口比浮窗窄时，`clamp` 的上下限会颠倒，浮窗被推到左侧外面。\n\n其余状态转换都保留了宽度、草稿和阅读位置。'],
  ] },
  { Key: 'pip-snap', Name: '浮窗吸附手感', Cwd: lumi, ...claude, Ago: '9m', Parent: 'pip', Talk: [
    ['from:pip', '做一个拖动吸附的原型，比较 8、12、20 像素三种距离。'],
    ['a', '12 像素最自然。8 像素经常错过，20 像素会在想留空隙时硬拽过去。松手时用 180 毫秒贴过去，拖动中只显示对齐线。'],
  ] },
  { Key: 'pip-agent', Name: '查找其他产品的画中画', Cwd: lumi, ...claude, Ago: '14m', Parent: 'pip', Native: true, Talk: [
    ['a', 'Arc 切走标签页时自动弹出视频小窗。macOS 的画中画贴四个角，拖到屏幕边缘外会收成一条把手。'],
  ] },
  { Key: 'map', Name: '地图里直接看到对话内容', Cwd: lumi, ...claude, Ago: '22m', Tokens: 96000, Talk: [
    ['u', '地图里的节点太小了，必须一个一个点才能看到最新消息。能不能直接显示内容？'],
    ['a', '可以把节点换成卡片，显示最近一次提问和回复的开头。缩小到一定程度时只留标题，避免糊成一片。\n\n卡片尺寸先按 280 × 150 试，大约能放下 4 行回复。'],
  ] },
  { Key: 'map-layout', Name: '卡片布局算法', Cwd: lumi, ...codex, Ago: '31m', Parent: 'map', Talk: [
    ['from:map', '节点变大以后，检查 1,200 个子代理时的布局耗时和重叠。'],
    ['sh', 'node --test tests/map-layout.test.cjs', 'ok 6 - 12,000 levels, 1,200 native agents'],
    ['a', '布局耗时 7 毫秒，没有重叠。只渲染视口内的卡片，滚动时最多挂载 24 张。'],
  ] },
  { Key: 'search', Name: '搜索结果不够准', Cwd: lumi, ...claude, Ago: '48m', Tokens: 141000, Talk: [
    ['u', '搜索好像不太准，搜两个字母会出来一堆不相关的会话。帮我查一下原因。'],
    ['sh', 'rg -n "score\\(" src/renderer', 'src/renderer/fuzzy.ts:4'],
    ['a', '找到了。模糊匹配会扫过会话 ID。ID 是 26 位随机字符，两个字母几乎总能按顺序凑出来，所以这些会话都被当成命中。\n\n另外消息只按时间排，同一个会话会连着占好几行。'],
    ['u', '那就按会话合并，再按相关度排。'],
    ['a', '改好了。现在一个会话只占一条，下面附最相关的一句。标题命中排在正文前面，越近的越靠前。'],
  ] },
  { Key: 'search-old', Name: '全文索引选型', Cwd: lumi, ...codex, Ago: '55h', Talk: [
    ['u', '比较 FTS5 的 unicode61 和 trigram，中文单字也要能搜到。'],
    ['a', 'trigram 至少要三个字符，中文常用词搜不到。建议用 unicode61，写入时把每个汉字拆成单独的词元。20 万条消息的索引约 90 MB，查询中位数 3 毫秒。'],
  ] },
  { Key: 'sidebar', Name: '左侧栏悬停预览', Cwd: lumi, ...claude, Ago: '1h20m', Talk: [
    ['u', '左边会话一多，我分不清哪个是哪个。鼠标停上去能不能看一眼最近聊了什么？'],
    ['a', '可以。停留 0.4 秒后在右侧弹出卡片，移到相邻的会话立即切换，离开就消失。\n\n键盘上用空格打开，方向键继续浏览，和访达的快速查看一样。'],
  ] },
  { Key: 'sidebar-fork', Name: '左侧栏悬停预览的分叉', Cwd: lumi, ...claude, Ago: '1h5m', Fork: 'sidebar', Talk: [
    ['u', '试试把预览放在侧栏里面，展开这一行。'],
    ['a', '试过了，展开会把下面的会话推走，鼠标一移动就跳。还是右侧弹出更稳。'],
  ] },
  { Key: 'drag', Name: '拖拽排序和分组', Cwd: lumi, ...claude, Ago: '3h10m', Talk: [
    ['u', '拖拽的落点不明显，我经常不知道松手会发生什么。'],
    ['a', '落点提示改成了实际结果的形状。靠边显示半栏，居中显示整栏，标题栏显示标签的位置。\n\n拖拽开始后，不能接收的区域会变淡。'],
  ] },
  { Key: 'release', Name: '发布 0.2 的检查清单', Cwd: lumi, ...claude, Ago: '26h', Talk: [
    ['u', '列一下发布 0.2 之前必须做完的事。'],
    ['a', '1. 三个平台的安装包签名。\n2. 首次启动引导。\n3. 崩溃后恢复布局。\n4. 更新 README 里的截图。'],
  ] },
  { Key: 'flaky', Name: '偶发失败的桌面测试', Cwd: lumi, ...codex, Ago: '28h', State: 'failed', Problem: 'API error 529: overloaded', Talk: [
    ['u', '项目选择器的测试在 CI 上偶尔超时，找出原因。'],
    ['sh', 'npm test -- library --repeat 20', '19 passed, 1 timed out'],
    ['a', '弹层动画还没结束时，点击落在了旧位置。等动画完成再点即可。'],
  ] },
  { Key: 'ship', Name: '免运费门槛算错一分钱', Cwd: shop, ...claude, Ago: '12m', Tokens: 54000, Talk: [
    ['u', '刚好满 73.51 元的订单还在收运费，查一下。'],
    ['sh', 'rg -n "freeShipping" src', 'src/checkout/shipping.ts:18\nsrc/cart/summary.ts:44'],
    ['w', 'src/checkout/shipping.ts', '@@ -16,5 +16,5 @@\n export function shipsFree(cents: number) {\n-  return cents > 7351\n+  return cents >= 7351\n }'],
    ['sh', 'npm test -- shipping', '✓ shipping.test.ts (4 tests)'],
    ['a', '结算页把门槛写成了严格大于，刚好达到的订单被排除在外。\n\n| 实付 | 修改前 | 修改后 |\n|---|---|---|\n| 73.50 | 收费 | 收费 |\n| 73.51 | 收费 | **免运费** |\n\n购物车页原本就是对的，没有改动。'],
  ] },
  { Key: 'ship-test', Name: '补充优惠券用例', Cwd: shop, ...codex, Ago: '16m', Parent: 'ship', Talk: [
    ['from:ship', '给优惠券叠加后的免运费门槛补测试。'],
    ['a', '补了 6 个用例，覆盖先减后判、移除优惠券、多张叠加。全部通过。'],
  ] },
  { Key: 'coupon', Name: '优惠券叠加顺序', Cwd: shop, ...codex, Ago: '2h5m', Talk: [
    ['u', '满减和折扣同时生效时，应该先算哪个？看看现在代码怎么做的。'],
    ['a', '现在先算折扣，再判断满减门槛。用户看到的是折后价，所以门槛也按折后价算，两处说法一致。\n\n需要留意的是，退款时要按原来的顺序反算。'],
  ] },
  { Key: 'checkout', Name: 'Checkout page loads slowly on mobile', Cwd: shop, ...claude, Ago: '5h', Talk: [
    ['u', 'LCP on the checkout page is 4.1s on a mid-range phone. Find the biggest win.'],
    ['sh', 'npx lighthouse http://localhost:3000/checkout --preset=perf', 'LCP 4.1 s\nTBT 610 ms'],
    ['a', 'The address autocomplete bundle is 412 KB and blocks the first render. Loading it when the field gets focus brings LCP down to 2.3s.\n\nThe remaining time is mostly the hero image. Serving AVIF saves another 300 ms.'],
  ] },
  { Key: 'dark', Name: '深色模式配色', Cwd: shop, ...claude, Ago: '30h', Talk: [
    ['u', '深色模式下按钮和背景对比度不够。'],
    ['a', '主按钮对比度从 3.1 提到 5.2，边框改用半透明白色。所有正文都达到了 AA。'],
  ] },
  { Key: 'retry', Name: '重试发货会生成两个运单', Cwd: api, ...codex, Ago: '35m', Tokens: 203000, Talk: [
    ['u', '客服反馈同一个订单出现两个运单号，复现并修掉。'],
    ['r', '怀疑重试时没有带幂等键。先看发货服务的超时处理。'],
    ['sh', 'go test ./shipping -run TestRetry -race -count 50', '--- FAIL: TestRetry (0.31s)\n    shipping_test.go:88: got 2 labels, want 1'],
    ['a', '能稳定复现。承运商接口超时后，我们用新的请求号重试，对方当成了另一单。\n\n改成用 `orderID + 包裹序号` 作为幂等键，重试始终复用。跑了 500 次没有再出现。'],
  ] },
  { Key: 'retry-side', Name: '幂等键要保存多久', Cwd: api, ...codex, Ago: '33m', Side: 'retry', Talk: [
    ['u', '幂等键需要保存多久？'],
    ['a', '承运商保留 24 小时，我们存 48 小时，覆盖一次隔夜重试。'],
  ] },
  { Key: 'migrate', Name: 'migrate orders to partitioned table', Cwd: api, ...codex, Ago: '1h45m', Talk: [
    ['u', 'Plan the migration of the orders table to monthly partitions with no downtime.'],
    ['a', 'Four steps, each reversible on its own.\n\n1. Create the partitioned table and a trigger that writes to both.\n2. Backfill by primary key in batches of 5,000.\n3. Compare counts and checksums per month.\n4. Swap the names in one transaction.\n\nThe backfill takes about 6 hours at the current write rate.'],
  ] },
  { Key: 'webhook', Name: 'Webhook signature check', Cwd: api, ...claude, Ago: '7h', Talk: [
    ['u', 'Add HMAC verification to the carrier webhook.'],
    ['w', 'internal/webhook/verify.go', '@@ -0,0 +1,3 @@\n+func verify(body, sig []byte) bool {\n+\treturn hmac.Equal(sum(body), sig)\n+}'],
    ['a', 'Requests without a valid signature now get a 401. Replays older than five minutes are rejected too.'],
  ] },
  { Key: 'rate', Name: '接口限流方案', Cwd: api, ...codex, Ago: '49h', Talk: [
    ['u', '对比令牌桶和滑动窗口，给出推荐。'],
    ['a', '推荐令牌桶。它允许短时突发，正好符合批量导入的流量特点。滑动窗口更平滑，但要多存一份时间戳。'],
  ] },
  { Key: 'weekly', Name: '整理本周周报', Cwd: notes, ...haiku, Ago: '19h', Talk: [
    ['u', '根据这周的提交整理一份周报，三段以内。'],
    ['a', '本周完成了免运费规则修复和订单表分区方案。搜索改为按会话合并结果。下周重点是发布 0.2。'],
  ] },
  { Key: 'reading', Name: '读书笔记：界面里的反馈', Cwd: notes, ...haiku, Ago: '72h', Talk: [
    ['u', '把这章讲反馈延迟的部分总结成要点。'],
    ['a', '- 100 毫秒以内，人会觉得是自己直接操作的。\n- 1 秒以内思路不会断。\n- 超过 1 秒要给进度。'],
  ] },
  { Key: 'old-pip', Name: '第一版收纳栏', Cwd: lumi, ...claude, Ago: '80h', Archived: true, Talk: [
    ['u', '做一个底部收纳栏，把暂时不看的窗格放进去，先看看顺不顺手。'],
    ['a', '收纳栏完成了。窗格收进去以后保留宽度、草稿和阅读位置。试用下来，鼠标要来回移到屏幕底部，不如让小窗缩在原地。'],
  ] },
  ...[['修复日期选择器时区', shop, '33h'], ['升级到 React 19', shop, '51h'], ['清理未使用的接口', api, '53h'], ['压测下单接口', api, '75h'],
    ['窗口记住上次位置', lumi, '29h'], ['输入法候选框被遮挡', lumi, '31h'], ['Codex 协议升级', lumi, '50h'], ['SSH 断线重连', lumi, '52h'],
    ['整理会议纪要', notes, '27h']].map(([Name, Cwd, Ago], i) => ({
    Key: 'more-' + i, Name, Cwd, Ago, ...(i % 2 ? codex : claude), Talk: [
      ['u', Name + '，先给出方案再动手。'], ['a', '方案已经确认，改动和测试都完成了。需要的话我可以把过程整理成文档。']],
  })),
]

// Populate a fresh private ledger in one transaction. All sessions are fake.
// Running thousands of separate thread.create turns would benchmark the bus
// and create thousands of sessions before the scroll measurement starts.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func main() {
	path := filepath.Join(os.Getenv("LUMI_HOME"), "lumi.db")
	if _, err := os.Stat(path); !os.IsNotExist(err) || os.Getenv("LUMI_FAKE") != "1" || os.Getenv("LUMI_HOME") == "" {
		panic("fixture needs a fresh fake home")
	}
	db, err := ledger.Open(path)
	if err != nil {
		panic(err)
	}
	defer db.Close()
	count, err := strconv.Atoi(os.Args[1])
	if err != nil {
		panic(err)
	}
	names := []string{
		"shipping-fix", "reviewer", "tests", "migrate-db", "docs-pass", "refactor auth",
		"bench linux", "更新依赖", "search-index", "导出日志", "watch mode", "窗口快捷键",
		"清理旧分支", "retry queue", "侧边栏交互", "检查 CI", "import-notes", "配色方案",
	}
	var threads []ledger.Thread
	var events []ledger.Record
	mode := ""
	if len(os.Args) > 2 {
		mode = os.Args[2]
	}
	relations := mode == "relations"
	start := time.Now().Add(-time.Hour)
	for i := range count {
		id := core.NewThreadID()
		t := ledger.Thread{ID: id, Root: id, Machine: db.Machine, Name: fmt.Sprintf("thread-%04d", i),
			Instance: "fake", Harness: "fake", State: ledger.Idle, Created: start.Add(time.Duration(i) * time.Second)}
		t.Activity = t.Created // zero activity would be auto-archived at startup
		if i < len(names) {
			t.Name = names[i]
		}
		if mode == "archive" {
			t.Cwd = fmt.Sprintf("/work/project-%d", i%31)
			t.Created = start.Add(time.Duration(i) * time.Millisecond).UTC()
			t.Activity = t.Created
			if i%5 != 0 {
				t.Archived = true
				t.ArchiveChangedAt = start.Add(time.Duration((34891*i)%3000000) * time.Millisecond).UTC()
				t.Parent = threads[i-i%5].ID
				t.Root, t.Depth = t.Parent, 1
			}
		}
		if (mode == "columns" || mode == "library") && i < len(columns) {
			sample := columns[i]
			t.Name, t.Turn = sample.name, 1
			t.Activity = start.Add(time.Duration(55-i) * time.Minute)
			topic := "thread/" + string(id)
			for _, ev := range slices.Concat([]core.Event{
				{Kind: core.EvTurnStarted, At: t.Activity.Add(-sample.duration)},
				{Kind: core.EvInput, Origin: core.OriginUser, Text: sample.question},
			}, sample.work, []core.Event{
				{Kind: core.EvMessage, ItemID: "answer", Text: sample.reply},
				{Kind: core.EvUsage, Usage: &core.Usage{ContextTokens: sample.tokens, ContextWindow: 128000,
					Last: &core.Tokens{Input: sample.tokens - 380, Cached: 12800, Output: 380, Reasoning: new(int64(92))}}},
				{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, At: t.Activity},
			}) {
				if ev.At.IsZero() {
					ev.At = t.Activity
				}
				events = append(events, ledger.Record{Topic: topic, Data: ledger.JSON(ev)})
			}
		}
		if mode == "library" {
			seedProject(&t, i, start, threads)
		}
		if mode == "prompts" && i > 0 {
			t.Parent, t.Root, t.Depth, t.Pinned = threads[0].ID, threads[0].ID, 1, true
			appendEvent := func(e core.Event) {
				events = append(events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)})
			}
			fromParent := func(text string) {
				appendEvent(core.Event{Kind: core.EvInput, Origin: core.OriginAgent,
					Delivered: []core.Delivered{{From: t.Parent, ID: core.NewMessageID(), Kind: "task", Text: text}}})
			}
			fromParent("请核对这个项目的发布流程。")
			if i == 1 || i == 3 {
				appendEvent(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "先检查变更记录。"})
			}
			for n := range 780 {
				appendEvent(core.Event{Kind: core.EvNotice, Text: fmt.Sprintf("核对第 %d 项", n+1)})
			}
			fromParent("我会处理发版。")
			if i == 1 {
				appendEvent(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Steer: true, Text: "加上回滚方案。"})
				fromParent("还需要检查部署环境。")
				appendEvent(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "汇总结果。"})
			}
			appendEvent(core.Event{Kind: core.EvMessage, Text: "检查完成，发布和回滚步骤已核实。"})
			appendEvent(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
		}
		// 20,000 events, as script:long 4000 would leave them.
		if mode == "long" {
			t.Turn = 4000
			usage := &core.Usage{ContextTokens: 38720, ContextWindow: 128000, Last: &core.Tokens{Input: 36000, Cached: 27000, Output: 2720}}
			log := []core.Event{{Kind: core.EvReady}}
			for n := 1; n <= t.Turn; n++ {
				text := fmt.Sprintf("第 %d 批验证完成。%s", n, strings.Repeat("所有记录均已核对。", n%9))
				log = append(log, core.Event{Kind: core.EvTurnStarted, Origin: core.OriginUser},
					core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: fmt.Sprintf("检查第 %d 批数据", n)})
				if n > 1 {
					log = append(log, core.Event{Kind: core.EvUsage, Usage: usage})
				}
				log = append(log, core.Event{Kind: core.EvMessage, ItemID: "result", Text: text},
					core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: text})
			}
			for n, e := range log {
				// Equal times would make the search index probe for a free row.
				e.At = t.Activity.Add(time.Duration(n-len(log)) * time.Millisecond)
				events = append(events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)})
			}
		}
		if relations && i == 0 {
			t.Turn = 1
			for _, ev := range []core.Event{
				{Kind: core.EvTurnStarted},
				{Kind: core.EvInput, Origin: core.OriginUser, Text: "这次发版前，还有哪些风险要处理？"},
				{Kind: core.EvMessage, ItemID: "summary", Text: "迁移脚本已经核实。还需要在预发环境验证两个场景。\n\n- 切换版本时，旧客户端能继续读取订单。\n- 重试发货时，同一笔订单只生成一个运单号。"},
				{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone},
			} {
				events = append(events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(ev)})
			}
		}
		if relations && i > 0 {
			parent := threads[0]
			if i == 3 {
				parent = threads[1]
			}
			t.Parent, t.Root, t.Depth = parent.ID, parent.Root, parent.Depth+1
			if count > 20 && count-i <= 5 {
				t.Name = []string{"验证旧客户端兼容性", "复核发货重试逻辑", "回放预发订单", "核对运单状态", "准备发布说明"}[count-i-1]
				t.Model, t.Effort = "echo-plus", "low"
			}
			if i == 2 {
				t.Name, t.NativeAgent, t.NativeID = "检查迁移风险", true, "migration-agent"
				t.Model, t.Effort = "echo", "low"
				topic := "thread/" + string(id)
				events = append(events, ledger.Record{Topic: topic, Data: ledger.JSON(core.Event{
					Kind: core.EvMessage, Text: "原生代理已核实迁移脚本。", ItemID: "report",
				})})
			}
		}
		if (i == 6 || i == 12) && mode != "library" {
			t.State = ledger.Stopped
		}
		threads = append(threads, t)
	}
	if err := db.Commit(ledger.State{}, ledger.State{}, threads, events, "", nil); err != nil {
		panic(err)
	}
	limit := 5
	if mode == "library" {
		limit = 18
	}
	threads = threads[:min(limit, len(threads))]
	if err := json.NewEncoder(os.Stdout).Encode(threads); err != nil {
		panic(err)
	}
}

// Similar directory names and a mix of branches, recents, and old projects
// keep tests from relying on the display name or on the order of the index.
func seedProject(t *ledger.Thread, i int, start time.Time, previous []ledger.Thread) {
	projects := []struct{ dir, name string }{
		{"commerce/storefront", "免运费规则"},
		{"commerce/storefront", "结算页改动"},
		{"commerce/storefront", "发布前验证"},
		{"lumi", "窄屏下的对话布局"},
		{"lumi", "跨机器搜索"},
		{"commerce/storefront", "优惠券叠加顺序"},
		{"lumi", "恢复上次工作现场"},
		{"lumi", "图标和快捷键"},
		{"commerce/storefront", "运费说明文案"},
		{"lumi", "处理超长回复"},
		{"docs/storefront", "使用指南"},
		{"design-system", "深色模式配色"},
		{"design-system", "字号和间距"},
		{"commerce/storefront", "购物车金额核对"},
		{"lumi", "远程目录补全"},
		{"docs/storefront", "迁移常见问题"},
		{"design-system", "组件库发布说明"},
		{"lumi", "清理旧构建"},
	}
	if i < len(projects) {
		t.Cwd = filepath.Join("/work", projects[i].dir)
		t.Name = projects[i].name
	} else {
		t.Cwd = filepath.Join("/work", fmt.Sprintf("project-%04d", i))
	}
	if i < len(columns) {
		t.ReplyAt = t.Activity
	} else {
		t.Activity = start.Add(time.Hour - time.Duration(i*i%3600)*time.Minute)
	}
	t.Created = t.Activity.Add(-time.Hour)
	t.Pinned = i == 5
	switch i {
	case 1, 2:
		t.Fork = &ledger.Fork{Mode: "branch", Source: previous[0].ID}
	case 17:
		t.Archived, t.ArchiveChangedAt = true, t.Activity
	}
}

// A table, a test plan and a code block exercise different wrapping paths
// as the strip changes between three, two and one visible conversations.
var columns = []struct {
	name, question, reply string
	duration              time.Duration
	tokens                int64
	work                  []core.Event
}{
	{"免运费规则", "为什么刚好满 73.51 元还会收运费？",
		"结算页把门槛写成了严格大于，刚好达到门槛的订单被排除在外。\n\n" +
			"### 临界值核对\n\n| 实付金额 | 当前 | 修正后 |\n|---|---|---|\n| 73.50 元 | 收费 | 收费 |\n| 73.51 元 | 收费 | **免运费** |\n| 73.52 元 | 免运费 | 免运费 |\n\n" +
			"只需改结算时的比较条件。商品页展示的规则已经正确。", 19 * time.Second, 24314,
		[]core.Event{{Kind: core.EvReasoning, ItemID: "compare", Text: "核对临界金额和优惠券的计算顺序。"}}},
	{"核对实现", "把修正后的代码和原因放在一起。",
		"运费计算统一使用分，直接比较两个整数。\n\n" +
			"```ts\nconst threshold = 7351\n\nfunction shipsFree(cents: number) {\n  return cents >= threshold\n}\n```\n\n" +
			"### 先算优惠，再判门槛\n\n优惠券会改变实付金额。传入折扣后的 `cents`，购物车和结算页就会显示相同的运费。", 14 * time.Second, 15798, nil},
	{"发布前验证", "补完边界测试，再列一下上线前要查的地方。",
		"三个临界金额和优惠券用例都通过了。\n\n" +
			"### 还要在预发环境验证\n\n1. 购物车实付 **73.51 元** 时，结算页显示免运费。\n2. 使用一张 1 元券，确认实付和运费一起刷新。\n3. 移除优惠券，确认运费恢复为零。\n\n" +
			"最后用同一订单对照支付页的实付总额。", 36 * time.Second, 30625,
		[]core.Event{
			{Kind: core.EvToolCompleted, ItemID: "test-cases", Tool: &core.ToolCall{
				Name: "fileChange", Status: "ok", Title: "Edit: shipping.test.ts",
				Changes: []core.FileChange{core.NewChange("shipping.test.ts", "update", "",
					"@@ -8,3 +8,4 @@\n   [7350, false],\n-  [7351, false],\n+  [7351, true],\n+  [7352, true],\n   [7451 - 100, true],\n")},
			}},
			{Kind: core.EvToolCompleted, ItemID: "tests", Tool: &core.ToolCall{
				Name: "commandExecution", Status: "ok", Title: "Run tests", Command: "npm test -- shipping", Output: "✓ shipping.test.ts (4 tests)",
			}},
		}},
}

package fake

// Scripted Echo turns for the desktop tests. No commands are executed.
import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

const markdown = "## 运费计算 · 边界检查\n\n" +
	"检查了 `shipping.ts` 和 [Go 测试文档](https://go.dev/doc/tutorial/add-a-test)。**满 73.51 元**时应当免运费。\n\n" +
	"- 金额统一换算为分，避免浮点误差。\n- 补充临界值及两侧的用例，参考 https://go.dev/ 。\n\n" +
	"| 金额 | 修改前 | 修改后 |\n| --- | --- | --- |\n| 73.50 | 收费 | 收费 |\n| 73.51 | 收费 | 免运费 |\n\n" +
	"```ts\nexport const freeShipping = (cents: number) => cents >= 7351\n```\n\n" +
	"```go\nfunc freeShipping(cents int) bool { return cents >= 7351 }\n```\n\n" +
	"```python\nassert free_shipping(7351) is True\n```"

func (s *Session) finish(text string) {
	s.Emit(core.Event{Kind: core.EvMessage, ItemID: "result", Text: text})
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: text})
}

func (s *Session) script(ctx context.Context, prompt string) bool {
	usage := core.Event{Kind: core.EvUsage, Usage: &core.Usage{ContextTokens: 38720, ContextWindow: 128000,
		Last: &core.Tokens{Input: 36000, Cached: 27000, CacheWrite: new(int64(1000)), Output: 2720, Reasoning: new(int64(1050))}}}
	call := func(name, title, output string) {
		tool := core.ToolCall{Name: name, Title: title}
		s.Emit(core.Event{Kind: core.EvToolStarted, ItemID: title, Tool: &tool})
		result := core.ToolCall{Name: name, Title: title, Status: "ok", Output: output}
		if name == "fileChange" {
			result.Changes = []core.FileChange{core.NewChange("src/shipping.ts", "update", "", output)}
			result.Output = ""
		}
		s.Emit(core.Event{Kind: core.EvToolCompleted, ItemID: title, Tool: result.Preview()})
	}
	q := core.Request{ID: "script-" + string(core.NewMessageID())}
	switch prompt {
	case "script:inspect":
		s.Emit(usage)
		s.Emit(core.Event{Kind: core.EvReasoning, ItemID: "plan", Text: "**验证订单门槛**与运费的关系。\n\n" + strings.Repeat("核对临界金额。\n\n", 48)})
		long := core.ToolCall{Name: "commandExecution", Title: "Shell: echo", Command: "echo " + strings.Repeat("界", 7000), Status: "ok"}
		s.Emit(core.Event{Kind: core.EvToolCompleted, ItemID: "long", Tool: long.Preview()})
		cmd := `"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command "Get-Content shipping.ts"`
		tool := core.ToolCall{Name: "commandExecution", Title: "Shell: " + cmd, Command: cmd, Output: "first\n" + strings.Repeat("log data\n", 5000) + "最后一行", Status: "ok"}
		s.Emit(core.Event{Kind: core.EvToolCompleted, ItemID: "log", Tool: tool.Preview()})
		call("fileChange", "Edit: src/shipping.ts", "@@ -1,641 +1,641 @@\n-before\n+after\n"+strings.Repeat(" context\n", 640))
		call("fileChange", "Edit: src/shipping.ts", "@@ -1 +1 @@\n-after\n+final\n")
		s.finish("处理完成。\n\n" + strings.Repeat("检查通过。\n\n", 50) + "最后一条说明")
	case "script:markdown":
		s.Emit(usage)
		s.finish(markdown)
	case "script:tools":
		s.Emit(core.Event{Kind: core.EvMessage, Text: "我会先核对运费规则，再跑一遍边界测试。"})
		call("Bash", "Bash: git status --short", " M src/shipping.ts")
		call("Read", "Read: src/shipping.ts", "return cents > 7351")
		call("Read", "Read: tests/shipping.test.ts", "expect(freeShipping(7351)).toBe(true)")
		call("commandExecution", "Shell: npm test", "✓ shipping.test.ts   3 项测试通过")
		s.Emit(usage)
		s.finish("临界值已经修正，**3 项测试全部通过**。")
	case "script:diff":
		call("fileChange", "Edit: src/shipping.ts", "--- a/src/shipping.ts\n+++ b/src/shipping.ts\n@@ -1,3 +1,4 @@\n export function freeShipping(cents: number) {\n-  return cents > 7351\n+  // Include the threshold.\n+  return cents >= 7351\n }")
		s.finish("已将免运费门槛改为包含 73.51 元。")
	case "script:approve":
		q.Kind, q.Tool = core.RequestPermission, "commandExecution"
		q.Title, q.Detail = "Shell: npm test", "验证运费计算的边界条件，运行项目的本地测试。"

	case "script:ask":
		q.Kind, q.Title = core.RequestQuestion, "发布设置"
		q.Questions = []core.Question{
			{ID: "env", Text: "发布到哪个环境？", Options: []core.Option{{Label: "预览", Description: "仅团队可见"}, {Label: "正式"}}},
			{ID: "checks", Text: "需要哪些检查？", Multi: true, Options: []core.Option{{Label: "单元测试"}, {Label: "集成测试"}}},
		}
	case "script:ask-one":
		q.Kind, q.Title = core.RequestQuestion, "切换时间"
		q.Questions = []core.Question{{ID: "when", Text: "新表准备好了，什么时候切换？", Options: []core.Option{{Label: "今晚"}, {Label: "周末"}}}}
	case "script:ask-same":
		q.Kind, q.Title = core.RequestQuestion, "继续发布"
		options := []core.Option{{Label: "是"}, {Label: "否"}}
		q.Questions = []core.Question{
			{ID: "a", Header: "预览", Text: "继续吗？", Options: options},
			{ID: "b", Header: "正式", Text: "继续吗？", Options: options},
		}
	case "script:stream":
		s.stream(ctx, core.EvTextDelta)
	case "script:thinking":
		s.stream(ctx, core.EvReasoningDelta)
	case "script:work":
		s.work(ctx)
	default:
		n, err := strconv.Atoi(strings.TrimPrefix(prompt, "script:long "))
		if err != nil || n < 1 {
			return false
		}
		for i := 1; i <= n; i++ {
			if ctx.Err() != nil {
				s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
				return true
			}
			if i > 1 {
				s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginUser})
				s.Emit(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: fmt.Sprintf("检查第 %d 批数据", i)})
				s.Emit(usage)
			}
			s.finish(fmt.Sprintf("第 %d 批验证完成。%s", i, strings.Repeat("所有记录均已核对。", i%9)))
		}
	}
	if q.Kind != "" {
		s.mu.Lock()
		s.prompt = q.ID
		s.mu.Unlock()
		s.Emit(core.Event{Kind: core.EvRequest, Request: &q})
	}
	return true
}

func (s *Session) stream(ctx context.Context, kind core.EventKind) {
	item := "result"
	if kind == core.EvReasoningDelta {
		item = "plan"
		s.Emit(core.Event{Kind: core.EvReasoning, ItemID: "blank", Text: "   "})
	}
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	var text strings.Builder
	for i := range 200 {
		select {
		case <-ctx.Done():
			s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
			return
		case <-ticker.C:
			part := []string{fmt.Sprintf("**第 %d 组**", i/4+1), " · 正在检查", "边界条件", "，通过。\n\n"}[i%4]
			s.Emit(core.Event{Kind: kind, ItemID: item, Text: part, Offset: text.Len()})
			text.WriteString(part)
		}
	}
	if kind == core.EvReasoningDelta {
		s.Emit(core.Event{Kind: core.EvReasoning, ItemID: item, Text: text.String()})
		s.finish("边界检查完成。")
		return
	}
	s.finish(text.String())
}

// A long turn at an agent's pace. Use it to watch a conversation from a
// small window, or several at once. It only ends when interrupted.
func (s *Session) work(ctx context.Context) {
	pause := func(d time.Duration) bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(d):
			return true
		}
	}
	files := []string{"layout.ts", "Strip.tsx", "Shelf.tsx", "drag.ts", "viewport.ts"}
	for i := 0; ; i++ {
		file := files[i%len(files)]
		id := fmt.Sprint("work-", i)
		tool := core.ToolCall{Name: "commandExecution", Title: "Shell: rg -n place src/renderer/strip/" + file, Command: "rg -n place src/renderer/strip/" + file}
		s.Emit(core.Event{Kind: core.EvToolStarted, ItemID: id, Tool: &tool})
		if !pause(1400 * time.Millisecond) {
			break
		}
		done := tool
		done.Status, done.Output = "ok", file+":42"
		s.Emit(core.Event{Kind: core.EvToolCompleted, ItemID: id, Tool: &done})
		var text strings.Builder
		for _, r := range fmt.Sprintf("看完了 `%s`。落点计算依赖窗格的实际宽度，窗口变化时要重新测量。接下来检查它和收纳栏之间的交接。", file) {
			s.Emit(core.Event{Kind: core.EvTextDelta, ItemID: id + "-text", Text: string(r), Offset: text.Len()})
			text.WriteRune(r)
			if !pause(35 * time.Millisecond) {
				break
			}
		}
		if ctx.Err() != nil {
			break
		}
		s.Emit(core.Event{Kind: core.EvMessage, ItemID: id + "-text", Text: text.String()})
		if !pause(900 * time.Millisecond) {
			break
		}
	}
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
}

func (s *Session) receipt(r core.Resolution) {
	switch {
	case len(r.Answers) > 0:
		s.finish(fmt.Sprint(r.Answers))
	case r.Allow:
		s.finish("已收到许可。")
	default:
		s.finish("已取消操作。" + r.Message)
	}
}

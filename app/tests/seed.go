// Populate a fresh private ledger in one transaction. All sessions are fake.
// Running thousands of separate thread.create turns would benchmark the bus
// and create thousands of sessions before the scroll measurement starts.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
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
	relations := len(os.Args) > 2 && os.Args[2] == "relations"
	start := time.Now().Add(-time.Hour)
	for i := range count {
		id := core.NewThreadID()
		t := ledger.Thread{ID: id, Root: id, Machine: db.Machine, Name: fmt.Sprintf("thread-%04d", i),
			Instance: "fake", Harness: "fake", State: ledger.Idle, Created: start.Add(time.Duration(i) * time.Second)}
		t.Activity = t.Created // zero activity would be auto-archived at startup
		if i < len(names) {
			t.Name = names[i]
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
		if i == 6 || i == 12 {
			t.State = ledger.Stopped
		}
		threads = append(threads, t)
	}
	if err := db.Commit(ledger.State{}, ledger.State{}, threads, events, "", nil); err != nil {
		panic(err)
	}
	if err := json.NewEncoder(os.Stdout).Encode(threads[:5]); err != nil {
		panic(err)
	}
}

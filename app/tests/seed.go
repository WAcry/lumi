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
	start := time.Now().Add(-time.Hour)
	for i := range count {
		id := core.NewThreadID()
		t := ledger.Thread{ID: id, Root: id, Machine: db.Machine, Name: fmt.Sprintf("thread-%04d", i),
			Instance: "fake", Harness: "fake", State: ledger.Idle, Created: start.Add(time.Duration(i) * time.Second)}
		t.Activity = t.Created // zero activity would be auto-archived at startup
		if i < len(names) {
			t.Name = names[i]
		}
		if i == 1 || i == 2 || i == 4 {
			parent := threads[0].ID
			if i == 4 {
				parent = threads[3].ID
			}
			t.Parent, t.Root, t.Depth = parent, parent, 1
		}
		if i == 6 || i == 12 {
			t.State = ledger.Stopped
		}
		threads = append(threads, t)
	}
	if err := db.Commit(ledger.State{}, ledger.State{}, threads, nil, "", nil); err != nil {
		panic(err)
	}
	if err := json.NewEncoder(os.Stdout).Encode(threads[:5]); err != nil {
		panic(err)
	}
}

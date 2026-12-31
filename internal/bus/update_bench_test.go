package bus

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// One durable tool event in the active session. The size of the idle
// conversation library should not affect the cost of this operation.
func BenchmarkBusUpdate(b *testing.B) {
	for _, size := range []int{1, 2000, 20000} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			db, err := ledger.Open(filepath.Join(b.TempDir(), "bench.db"))
			if err != nil {
				b.Fatal(err)
			}
			defer db.Close()
			threads := make(map[ID]Thread, size)
			var active ID
			for range size {
				id := core.NewThreadID()
				threads[id] = Thread{ID: id, Root: id, Name: "test", State: ledger.Idle, Created: time.Now()}
				active = id
			}
			bus := &Bus{db: db, ctx: b.Context(), state: ledger.State{Threads: threads}}
			b.ReportAllocs()
			for b.Loop() {
				err := bus.update(func(c *change) error {
					c.record(active, core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Name: "Read", Title: "Read: file"}})
					return nil
				})
				if err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

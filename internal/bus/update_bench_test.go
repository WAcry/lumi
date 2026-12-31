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

// A tool event in one active session with many unrelated assignments.
func BenchmarkIndexChangesWithAssignments(b *testing.B) {
	for _, size := range []int{128, 512, 1024} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			s := ledger.State{Threads: make(map[ID]Thread)}
			for range size {
				a, c := core.NewThreadID(), core.NewThreadID()
				s.Threads[a] = Thread{ID: a, Root: a, State: ledger.Idle}
				s.Threads[c] = Thread{ID: c, Root: a, State: ledger.Idle}
				s.Pending = append(s.Pending, Message{From: a, To: c, NeedsReply: true, State: ledger.InContext})
			}
			id := core.NewThreadID()
			s.Threads[id] = Thread{ID: id, Root: id, State: ledger.Running}
			t := s.Threads[id]
			t.Activity = time.Now()
			b.ReportAllocs()
			for b.Loop() {
				c := change{State: s, writes: map[ID]Thread{id: t}}
				c.changes(s)
				if len(c.events) != 1 {
					b.Fatal("wrong number of events")
				}
			}
		})
	}
}

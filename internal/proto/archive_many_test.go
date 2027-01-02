package proto

import (
	"testing"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestThreadArchiveMany(t *testing.T) {
	s, start := sessions(t)
	first, second := start(), start()
	a, b := first.Spec.Thread, second.Spec.Thread
	for _, session := range []*controlledSession{first, second} {
		session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	}
	waitFor(t, func() bool {
		x := s.Bus.Index()
		return x.Threads[0].State == ledger.Idle && x.Threads[1].State == ledger.Idle
	})
	c := connect(t, s)
	_, seq, err := s.DB.Bounds("index")
	must(t, err)
	verify := func(archived bool, version uint64) {
		t.Helper()
		_, last, err := s.DB.Bounds("index")
		must(t, err)
		if last != seq {
			t.Fatalf("index seq %d, want %d", last, seq)
		}
		for _, got := range s.Bus.Index().Threads {
			if got.Archived != archived || got.TriageVersion != version {
				t.Fatal(got)
			}
		}
	}
	const op = "thread.archiveMany"
	args := func(va, vb uint64) map[string]any {
		return map[string]any{"items": []map[string]any{{"thread": a, "expected": va}, {"thread": b, "expected": vb}}}
	}
	for _, bad := range []map[string]any{
		{"thread": b}, {"thread": b, "expected": nil}, {"thread": b, "expected": -1},
		{"thread": a, "expected": 0}, {"thread": "missing", "expected": 0}, {"expected": 0},
	} {
		if c.Call(op, map[string]any{"items": []any{map[string]any{"thread": a, "expected": 0}, bad}}, nil) == nil {
			t.Fatal("accepted", bad)
		}
	}
	if e, ok := c.Call(op, args(0, 1), nil).(*Error); !ok || e.Message != "thread triage changed" {
		t.Fatal("expected a version conflict", e)
	}
	verify(false, 0)
	var ok bool
	must(t, c.CallID("archive", op, args(0, 0), &ok))
	if !ok {
		t.Fatal("missing success result")
	}
	seq += 2
	verify(true, 1)
	other := connect(t, s)
	if other.Call(op, args(1, 1), nil) == nil {
		t.Fatal("archived twice")
	}
	// A receipt that got lost repeats the same answer.
	for _, client := range []*Client{other, connect(t, s)} {
		var restored map[core.ThreadID]uint64
		must(t, client.CallID("restore", "thread.restoreTriage", args(1, 1), &restored))
		if restored[a] != 2 || restored[b] != 2 {
			t.Fatal(restored)
		}
	}
	seq += 2
	must(t, other.CallID("archive", op, args(0, 0), nil))
	verify(false, 2)
	var version uint64
	must(t, c.Call("thread.snooze", map[string]any{"thread": a, "until": "forever", "expected": 2}, &version))
	if version != 3 {
		t.Fatal("version", version)
	}
}

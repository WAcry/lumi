package proto

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestThreadSnooze(t *testing.T) {
	s, start := sessions(t)
	session := start()
	id := session.Spec.Thread
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	writer, reader := connect(t, s), connect(t, s)
	before, err := reader.Index()
	must(t, err)
	_, seq, err := s.DB.Bounds("index")
	must(t, err)
	_, history, err := s.DB.Bounds("thread/" + string(id))
	must(t, err)
	expect := func(want string) {
		t.Helper()
		ev := next(t, reader)
		seq++
		var summary bus.Summary
		must(t, json.Unmarshal(ev.Ev, &summary))
		if ev.T != "ev" || ev.Topic != "index" || ev.Seq != seq || summary.ID != id ||
			!summary.Activity.Equal(before.Threads[0].Activity) || summary.SnoozedUntil != want ||
			bytes.Contains(ev.Ev, []byte(`"snoozedUntil"`)) != (want != "") {
			t.Fatalf("unexpected index event %d: %s", ev.Seq, ev.Ev)
		}
	}
	const op = "thread.snooze"
	args := map[string]any{"thread": id, "until": "forever"}
	var ok bool
	must(t, writer.CallID("once", op, args, &ok))
	if !ok {
		t.Fatal("missing success result")
	}
	expect("forever")
	for _, bad := range []map[string]any{
		{"thread": id}, {"thread": id, "until": nil}, {"thread": id, "until": 0},
		{"thread": id, "until": "yesterday"}, {"until": "forever"}, {"thread": "missing", "until": ""},
		{"thread": id, "until": "forever", "expected": "forever"},
	} {
		if writer.Call(op, bad, nil) == nil {
			t.Fatal("accepted", bad)
		}
	}
	reconnected := connect(t, s)
	snap, err := reconnected.Index()
	must(t, err)
	if snap.Threads[0].SnoozedUntil != "forever" {
		t.Fatal(snap)
	}
	must(t, writer.Call(op, args, nil))
	// The other connection has a stale view when the user visits the
	// reminder. Its acknowledgement must not dismiss the new deadline.
	const later = "2099-01-01T01:00:00Z"
	must(t, writer.Call(op, map[string]any{"thread": id, "until": later}, nil))
	expect(later)
	stale := map[string]any{"thread": id, "until": "", "expected": snap.Threads[0].SnoozedUntil}
	must(t, reconnected.CallID("stale", op, stale, nil))
	if got := s.Bus.Index().Threads[0].SnoozedUntil; got != later {
		t.Fatal("dismissed newer reminder", got)
	}
	must(t, reconnected.Call(op, map[string]any{"thread": id, "until": "", "expected": later}, nil))
	expect("")
	must(t, writer.Call(op, args, nil))
	expect("forever")
	must(t, writer.CallID("stale", op, stale, nil))
	if got := s.Bus.Index().Threads[0].SnoozedUntil; got != "forever" {
		t.Fatal("replayed stale dismissal", got)
	}
	clearArgs := map[string]any{"thread": id, "until": ""}
	must(t, writer.Call(op, clearArgs, nil))
	expect("")
	must(t, writer.Call(op, clearArgs, nil))
	// A retry on another connection must use the original receipt, even
	// after an intervening clear.
	must(t, reconnected.CallID("once", op, args, nil))
	_, last, err := s.DB.Bounds("index")
	must(t, err)
	_, end, err := s.DB.Bounds("thread/" + string(id))
	must(t, err)
	if last != seq || history != end || s.Bus.Index().Threads[0].SnoozedUntil != "" {
		t.Fatal("duplicate mutation or changed thread history")
	}
}

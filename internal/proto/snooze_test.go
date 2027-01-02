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
	var version uint64
	expect := func(want string) {
		t.Helper()
		ev := next(t, reader)
		seq++
		version++
		var summary bus.Summary
		must(t, json.Unmarshal(ev.Ev, &summary))
		if ev.T != "ev" || ev.Topic != "index" || ev.Seq != seq || summary.ID != id || summary.TriageVersion != version ||
			!summary.Activity.Equal(before.Threads[0].Activity) || summary.SnoozedUntil != want ||
			bytes.Contains(ev.Ev, []byte(`"snoozedUntil"`)) != (want != "") {
			t.Fatalf("unexpected index event %d: %s", ev.Seq, ev.Ev)
		}
	}
	const op = "thread.snooze"
	args := map[string]any{"thread": id, "until": "forever"}
	var undo *bus.TriageItem
	must(t, writer.CallID("once", op, args, &undo))
	if undo == nil || *undo.Expected != 1 || undo.SnoozedUntil != "" {
		t.Fatal(undo)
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
	if snap.Threads[0].SnoozedUntil != "forever" || snap.Threads[0].TriageVersion != version {
		t.Fatal(snap)
	}
	must(t, writer.Call(op, args, nil))
	// The other connection has a stale view when the user visits the
	// reminder. Its acknowledgement must not dismiss the new deadline.
	const later = "2099-01-01T01:00:00Z"
	must(t, writer.Call(op, map[string]any{"thread": id, "until": later, "expected": version}, nil))
	expect(later)
	stale := map[string]any{"thread": id, "until": "", "expected": snap.Threads[0].TriageVersion}
	rejected := func(err error) {
		t.Helper()
		if e, ok := err.(*Error); !ok || e.Message != "thread triage changed" {
			t.Fatal("expected a version conflict", err)
		}
	}
	rejected(reconnected.CallID("stale", op, stale, nil))
	if got := s.Bus.Index().Threads[0].SnoozedUntil; got != later {
		t.Fatal("dismissed newer reminder", got)
	}
	must(t, reconnected.Call(op, map[string]any{"thread": id, "until": "", "expected": version}, nil))
	expect("")
	must(t, writer.Call(op, args, nil))
	expect("forever")
	rejected(writer.CallID("stale", op, stale, nil))
	rejected(writer.Call(op, stale, nil))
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

func TestConcurrentReminderAndArchive(t *testing.T) {
	s, start := sessions(t)
	session := start()
	id := session.Spec.Thread
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	a, b := connect(t, s), connect(t, s)
	changed := func(err error) {
		t.Helper()
		if e, ok := err.(*Error); !ok || e.Message != "thread triage changed" {
			t.Fatalf("expected version conflict, got %v", err)
		}
	}
	// Both devices saw an initial version of zero. Exactly one can act
	// on that version, even if the competing request is a different op.
	var expected uint64
	snooze := CommandArgs{Thread: id, Until: new("forever"), Expected: &expected}
	archive := CommandArgs{Thread: id, Archived: true, Expected: &expected}
	results := make(chan error, 2)
	go func() { results <- a.Call("thread.snooze", snooze, nil) }()
	go func() { results <- b.Call("thread.archive", archive, nil) }()
	first, second := <-results, <-results
	if (first == nil) == (second == nil) {
		t.Fatal(first, second)
	}
	if first != nil {
		changed(first)
	} else {
		changed(second)
	}
	got := s.Bus.Index().Threads[0]
	if got.TriageVersion != 1 || got.Archived == (got.SnoozedUntil == "forever") {
		t.Fatal(got)
	}
	changed(a.Call("thread.snooze", snooze, nil))
	changed(b.Call("thread.archive", archive, nil))

	// A new request reveals the thread and invalidates both open menus
	// in the same commit, regardless of which device won.
	expected = got.TriageVersion
	session.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestQuestion, Async: true, ID: "new"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 1 })
	changed(a.Call("thread.snooze", snooze, nil))
	changed(b.Call("thread.archive", archive, nil))
	got = s.Bus.Index().Threads[0]
	if got.Archived || got.SnoozedUntil != "" || got.TriageVersion != 2 {
		t.Fatal(got)
	}
	expected = got.TriageVersion
	must(t, a.Call("thread.archive", archive, nil))
	archive.Archived = false
	changed(b.Call("thread.archive", archive, nil))
	expected++
	must(t, b.Call("thread.archive", archive, nil))
	if got := s.Bus.Index().Threads[0]; got.Archived || got.TriageVersion != 4 {
		t.Fatal(got)
	}
}

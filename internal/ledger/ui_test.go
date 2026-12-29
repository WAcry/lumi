package ledger

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func TestPhaseZeroHistory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lumi.db")
	d, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	id, msg := core.NewThreadID(), core.NewMessageID()
	when := time.Now().UTC()
	// Phase 0 stored model and effort directly on the thread and only
	// recorded the message position in the input event's markers.
	insert := func(query string, key, value any) {
		if _, err := d.Exec(query, key, string(JSON(value))); err != nil {
			d.Close()
			t.Fatal(err)
		}
	}
	insert("INSERT INTO threads VALUES(?,?)", id, map[string]any{
		"id": id, "root": id, "model": "old", "effort": "high", "created": when.Add(-time.Hour),
	})
	insert("INSERT INTO messages VALUES(?,?)", msg, map[string]any{"id": msg, "recipient": id, "state": Settled})
	insert("INSERT INTO events VALUES(?,1,?)", "thread/"+string(id), core.Event{Kind: core.EvInput, At: when, Markers: []core.MessageID{msg}})
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	d, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	state, err := d.Load()
	if err != nil {
		t.Fatal(err)
	}
	thread := state.Threads[id]
	if !thread.Activity.Equal(when) || thread.Settings != (core.Settings{Model: "old", Effort: "high"}) {
		t.Fatal(thread)
	}
	if seq, err := d.ContextSeq(id, msg); err != nil || seq != 1 {
		t.Fatal(seq, err)
	}
	if _, err := d.ContextSeq("other", msg); err == nil {
		t.Fatal("wrong recipient")
	}
}

func TestDraftAndCommandAreAtomic(t *testing.T) {
	d, err := Open(filepath.Join(t.TempDir(), "lumi.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if _, err = d.Exec("CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT,'disk failure'); END"); err != nil {
		t.Fatal(err)
	}
	if err = d.PutDraft("retry", "thread", JSON([]string{"new"})); err == nil {
		t.Fatal("ignored failure")
	}
	if data, err := d.Draft("thread"); err != nil || string(data) != "[]" {
		t.Fatal("draft changed without command", err, string(data))
	}
}

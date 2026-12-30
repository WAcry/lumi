package ledger

import (
	"path/filepath"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestContextSeq(t *testing.T) {
	d, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	id, delivered, rejected := core.NewThreadID(), core.NewMessageID(), core.NewMessageID()
	state := State{Pending: []Message{
		{ID: delivered, To: id, State: Settled, ContextSeq: 17},
		{ID: rejected, To: id, State: Settled},
	}}
	if err := d.Commit(State{}, state, nil, nil, "", nil); err != nil {
		t.Fatal(err)
	}
	if seq, err := d.ContextSeq(id, delivered); err != nil || seq != 17 {
		t.Fatal(seq, err)
	}
	if _, err := d.ContextSeq("other", delivered); err == nil {
		t.Fatal("wrong recipient")
	}
	if _, err := d.ContextSeq(id, rejected); err == nil {
		t.Fatal("rejected message has no position")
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

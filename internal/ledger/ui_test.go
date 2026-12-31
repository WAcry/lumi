package ledger

import (
	"database/sql"
	"path/filepath"
	"strings"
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
	if _, err = d.PutDraft("retry", "thread", "A", Draft{Parts: JSON([]string{"new"})}); err == nil {
		t.Fatal("ignored failure")
	}
	if data, err := d.Draft("thread", "A"); err != nil || string(data.Parts) != "[]" {
		t.Fatal("draft changed without command", err, string(data.Parts))
	}
}

func TestDelayedDraftReplayAfterCacheExpiry(t *testing.T) {
	d, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	save := func(device, cmd, base, text string) string {
		t.Helper()
		saved, err := d.PutDraft(cmd, "thread", device, Draft{
			Version: base, Parts: JSON([]core.Part{{Kind: core.PartText, Text: text}}),
		})
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	expire := func() {
		t.Helper()
		if _, err := d.Exec("DELETE FROM commands"); err != nil {
			t.Fatal(err)
		}
	}
	base := save("A", "uncertain", "", "not acknowledged")
	expire()
	// Recover through a renamed device with the original version still
	// present. Re-inserting that revision must never abort the ledger.
	if version := save("renamed", "uncertain", "", "not acknowledged"); version != base {
		t.Fatal(version)
	}
	current := save("B", "other", base, "continued on B")
	expire()
	// A second editor using the original device name consumes B's edit,
	// then goes offline before the first editor's retry.
	current = save("A", "alias", current, "continued via another host alias")
	expire()
	if version := save("A", "uncertain", "", "not acknowledged"); version != base {
		t.Fatal(version)
	}
	visible, err := d.Draft("thread", "A")
	if err != nil || visible.Version != current {
		t.Fatal("a replay resurrected the consumed draft", visible, err)
	}
}

func TestDraftConflictPreservesBothVersions(t *testing.T) {
	d, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	save := func(device, cmd, base, text string) string {
		t.Helper()
		parts := []core.Part{}
		if text != "" {
			parts = append(parts, core.Part{Kind: core.PartText, Text: text})
		}
		version, err := d.PutDraft(cmd, "thread", device, Draft{Version: base, Parts: JSON(parts)})
		if err != nil {
			t.Fatal(err)
		}
		return version
	}
	check := func(device, version string) {
		t.Helper()
		draft, err := d.Draft("thread", device)
		if err != nil || draft.Version != version {
			t.Fatal(device, draft, err)
		}
	}
	initial := save("A", "first", "", "old")
	check("B", initial)
	b := save("B", "second", initial, "new draft and attachments")
	save("A", "stale-send", initial, "")
	check("B", b)
	check("A", b)
	a := save("A", "third", initial, "different concurrent edit")
	check("B", b)
	check("A", a)
	check("C", a)
	save("A", "send-A", a, "")
	check("B", b)
	save("B", "send-B", b, "")
	check("C", "")
}

func TestOpenLeavesIncompatibleLedgerUntouched(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lumi.db")
	original, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	if _, err := original.Exec(`CREATE TABLE drafts(thread TEXT PRIMARY KEY,parts TEXT);
        INSERT INTO drafts VALUES ('thread','hold on to this')`); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"0", "1", "99"} {
		if _, err := original.Exec("PRAGMA user_version=" + version); err != nil {
			t.Fatal(err)
		}
		db, err := Open(path)
		if db != nil {
			db.Close()
			t.Fatal("opened an incompatible database")
		}
		if err == nil || !strings.Contains(err.Error(), "LUMI_HOME") {
			t.Fatal(err)
		}
		var tables int
		var text, stored string
		if err := original.QueryRow(`SELECT (SELECT count(*) FROM sqlite_schema WHERE type='table'),parts,user_version
            FROM drafts,pragma_user_version`).Scan(&tables, &text, &stored); err != nil || tables != 1 || text != "hold on to this" || stored != version {
			t.Fatal(tables, text, stored, err)
		}
	}
}

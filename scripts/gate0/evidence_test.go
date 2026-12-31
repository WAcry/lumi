//go:build gate

package gate0

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func read[T any](t *testing.T, db *sql.DB, query string, args ...any) []T {
	t.Helper()
	rows, err := db.Query(query, args...)
	check(t, err)
	defer rows.Close()
	var result []T
	for rows.Next() {
		var raw []byte
		var v T
		check(t, rows.Scan(&raw))
		check(t, json.Unmarshal(raw, &v))
		result = append(result, v)
	}
	check(t, rows.Err())
	return result
}

type trace struct {
	starts        []core.Origin
	ends          []core.Event
	sent          []core.MessageID
	spawned, diff bool
}

func (g *gate) inspect(db *sql.DB, t ledger.Thread, delivered map[core.MessageID][]core.ThreadID) trace {
	var tr trace
	diffCalls := map[string]bool{}
	for _, e := range read[core.Event](g.T, db, "SELECT data FROM events WHERE topic=? ORDER BY seq", "thread/"+string(t.ID)) {
		switch e.Kind {
		case core.EvSent:
			tr.sent = append(tr.sent, core.MessageID(e.ItemID))
		case core.EvInput:
			for _, id := range e.Markers {
				delivered[id] = append(delivered[id], t.ID)
			}
			g.Log(e.Kind, e.Origin, e.Markers)
		case core.EvToolStarted:
			g.Log(e.Kind, e.Tool.Title)
			if strings.Contains(e.Tool.Title, "git diff") {
				diffCalls[e.ItemID] = true
			}
			if t.Parent == "" && t.Harness == core.HarnessCodex && tr.spawned && len(tr.ends) == 0 {
				g.Error("Codex used another tool after spawning:", e.Tool.Title)
			}
		case core.EvToolCompleted:
			g.Log(e.Kind, e.Tool.Title, e.Tool.Status)
			if e.Tool.Status == "ok" {
				if strings.HasSuffix(e.Tool.Title, "thread_spawn") && len(tr.ends) == 0 {
					tr.spawned = true
				}
				if diffCalls[e.ItemID] || strings.Contains(e.Tool.Output, "return cents > 7351") {
					tr.diff = true
				}
			}
		case core.EvTurnStarted:
			tr.starts = append(tr.starts, e.Origin)
			g.Log(e.Kind, e.Origin)
		case core.EvTurnCompleted:
			tr.ends = append(tr.ends, e)
			g.Log(e.Kind, e.Outcome, e.Text)
			if e.Outcome != core.OutcomeDone {
				g.Error(e.Outcome, e.Error)
			}
		case core.EvNotice, core.EvExited:
			g.Log(e.Kind, e.Text, e.Error)
		}
	}
	return tr
}

func (g *gate) verify(root, harness, model string, crash bool) {
	if g.shutdown != nil {
		g.shutdown()
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(g.home, "lumi.db"))+"?mode=ro&_pragma=busy_timeout(5000)")
	check(g.T, err)
	defer db.Close()
	threads := read[ledger.Thread](g.T, db, "SELECT data FROM threads ORDER BY rowid")
	messages := read[ledger.Message](g.T, db, "SELECT data FROM messages ORDER BY rowid")
	// Count actual acknowledgements, including across restarts. A single
	// settled row on its own would hide repeated submissions of that ID.
	delivered := map[core.MessageID][]core.ThreadID{}
	traces := map[core.ThreadID]trace{}
	for _, t := range threads {
		g.Logf("%s %s %s effort=%s native=%s state=%s turns=%d wakes=%d", t.ID, t.Harness, t.Model, t.Effort, t.NativeID, t.State, t.Turn, t.Wakes)
		if t.State != ledger.Idle || t.NativeID == "" || t.Problem != "" || t.Cwd != g.repo {
			g.Errorf("%s not healthy in test repo: %s %s", t.ID, t.Problem, t.Cwd)
		}
		traces[t.ID] = g.inspect(db, t, delivered)
	}
	if len(delivered) != len(messages) {
		g.Error("unexpected input markers", delivered)
	}
	for _, m := range messages {
		g.Logf("%s %s %s -> %s reply_to=%s %s/%s deliveries=%d", m.ID, m.Kind, m.From, m.To, m.ReplyTo, m.State, m.Outcome, len(delivered[m.ID]))
		if m.State != ledger.Settled || !slices.Equal(delivered[m.ID], []core.ThreadID{m.To}) {
			g.Error("unsettled, missing or duplicate", m.ID, delivered[m.ID])
		}
	}
	if len(threads) == 0 || string(threads[0].ID) != root || string(threads[0].Harness) != harness || threads[0].Model != model {
		g.Fatal("wrong parent")
	}
	parent := threads[0]
	p := traces[parent.ID]
	if harness == "fake" {
		if len(messages) != 1 || messages[0].Outcome != "done" || len(p.ends) != 1 || p.ends[0].Text != "sshbox echo" {
			g.Fatal("no echo")
		}
		return
	}
	want := 3
	starts := []core.Origin{core.OriginAgent}
	if crash {
		want++
		starts = append(starts, core.OriginLumi)
	}
	if len(threads) != 2 || len(messages) != want {
		g.Fatalf("want one child and %d messages", want)
	}
	child := threads[1]
	c := traces[child.ID]
	if child.Parent != parent.ID || child.Harness == parent.Harness || !p.spawned || !c.diff {
		g.Error("expected a successful cross-harness spawn and review of git diff")
	}
	if parent.Harness == core.HarnessClaude && (child.Harness != core.HarnessCodex || child.Model != "gpt-6-luna") ||
		parent.Harness == core.HarnessCodex && (child.Harness != core.HarnessClaude || child.Model != "haiku") {
		g.Errorf("unexpected reviewer %s %s", child.Harness, child.Model)
	}
	if !slices.Equal(p.starts, []core.Origin{core.OriginUser, core.OriginAgent}) || len(p.ends) != 2 ||
		!slices.Equal(c.starts, starts) || len(c.ends) != 1 {
		g.Fatal("unexpected parent or reviewer turn history", p.starts, c.starts)
	}
	user, task, reply := messages[0], messages[1], messages[want-1]
	if user.From != "user" || user.To != parent.ID || user.Outcome != "done" ||
		task.Kind != "task" || !task.NeedsReply || task.From != parent.ID || task.To != child.ID || task.Outcome != "replied" ||
		!slices.Equal(c.sent, []core.MessageID{reply.ID}) || reply.Kind != "reply" || reply.From != child.ID || reply.To != parent.ID || reply.ReplyTo != task.ID || reply.Outcome != "done" {
		g.Error("incorrect task/reply chain")
	}
	g.Logf("parent ended %s, reply stored %s, acknowledged %s", user.SettledAt, reply.StoredAt, reply.ContextAt)
	if !user.SettledAt.Before(reply.StoredAt) || reply.ContextAt.Before(user.SettledAt) {
		g.Error("the parent had not finished its turn before the result arrived")
	}
	if crash {
		note := messages[2]
		if note.Kind != "note" || note.From != "lumi" || note.To != child.ID || note.Outcome != "done" || !task.ContextAt.Before(note.StoredAt) {
			g.Error("missing restart note after confirmed task input")
		}
	}
	for _, text := range []string{reply.Text, p.ends[1].Text} {
		if !strings.Contains(strings.ReplaceAll(text, ",", ""), "7351") || !(strings.Contains(text, ">=") || strings.Contains(text, "≥") || strings.Contains(strings.ToLower(text), "inclusive")) {
			g.Errorf("missing boundary or fix in %q", text)
		}
	}
}

package ledger

import (
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func searchDB(t *testing.T) *DB {
	t.Helper()
	db, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func appendEvents(t *testing.T, d *DB, id core.ThreadID, events ...core.Event) {
	t.Helper()
	records := make([]Record, len(events))
	for i, e := range events {
		records[i] = Record{Topic: "thread/" + string(id), Data: JSON(e)}
	}
	if err := d.Commit(State{}, State{}, nil, records, "", nil); err != nil {
		t.Fatal(err)
	}
}

func searchScope(thread core.ThreadID) []Segment {
	if thread == "" {
		return nil
	}
	return []Segment{{Thread: thread, Through: math.MaxInt64}}
}

func search(t *testing.T, d *DB, query string, thread core.ThreadID, cursor int64, limit int) SearchPage {
	t.Helper()
	p, err := d.Search(t.Context(), query, searchScope(thread), cursor, limit)
	if err != nil || p.Hits == nil {
		t.Fatalf("%q: %+v, %v", query, p, err)
	}
	return p
}

func TestSearchTerms(t *testing.T) {
	d := searchDB(t)
	const text = "检查消息记录，搜索结果按时间排序。ひらがな カタカナ 한국어 Go语言Server Café. foo-bar \"quote\""
	appendEvents(t, d, "thr_test", core.Event{Kind: core.EvMessage, Text: text})
	for _, q := range []string{
		"索", "搜索", "索结果", "搜索结果", "らが", "タカ", "국어",
		"gO语言Ser", "语言SERVER", "cafe", "SERv", " foo-b\t  检查", `foo"bar`,
		`"quote"`, `... *** :: () " foo`, "结果\n消息", "消息 ， 排序",
	} {
		p := search(t, d, q, "", 0, 0)
		if len(p.Hits) != 1 || p.Hits[0].Snippet != text {
			t.Errorf("%q: %+v", q, p)
		}
	}
	for _, q := range []string{
		"", " ...，。", `" () -* :^`, "消息果", "foo notpresent", "erver", "thr_test",
		`absent OR foo`, `foo NOT absent`, `foo"*) OR body:("bar`, `NEAR(foo)`, `"quoted`,
	} {
		if p := search(t, d, q, "", 0, 0); len(p.Hits) != 0 || p.Cursor != 0 {
			t.Errorf("%q: %+v", q, p)
		}
	}
}

func TestSearchSnippet(t *testing.T) {
	d := searchDB(t)
	const source = "👋  中  文  \t文\n  "
	const needle = "CAFÉ-Bar  中文"
	text := "subcafe " + strings.Repeat(source, 20) + needle + strings.Repeat("尾", 220)
	appendEvents(t, d, "t", core.Event{Kind: core.EvMessage, Text: text})
	for _, q := range []string{"cafe", "cafe.ba", "尾 caf", "尾尾"} {
		p := search(t, d, q, "", 0, 1)
		if len(p.Hits) != 1 {
			t.Fatalf("%q: %+v", q, p)
		}
		s := p.Hits[0].Snippet
		if utf8.RuneCountInString(s) != 200 || !strings.HasPrefix(s, "…") || !strings.HasSuffix(s, "…") ||
			!strings.Contains(text, strings.Trim(s, "…")) || (q != "尾尾" && !strings.HasPrefix(string([]rune(s)[60:]), needle)) {
			t.Errorf("%q: %q", q, s)
		}
	}
}

func TestSearchOnlyMessageBodies(t *testing.T) {
	d := searchDB(t)
	at := time.Now().UTC()
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "body user", At: at, Markers: []core.MessageID{"m1"}},
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "body message", At: at},
		core.Event{Kind: core.EvMessage, Text: "body interim", At: at, ItemID: "internal"},
		core.Event{Kind: core.EvMessage, Text: "body final", At: at},
		core.Event{Kind: core.EvInput, Origin: core.OriginAgent, At: at,
			Text: "<lumi-message>body first</lumi-message> replyhint",
			Delivered: []core.Delivered{
				{ID: "a", From: "other", Text: "body first"},
				{ID: "b", From: "peer", Text: "body second"},
				{ID: "c", From: "lumi", Kind: "note", Text: "body note"},
			}},
		core.Event{Kind: core.EvInput, Origin: core.OriginLumi, Text: "body note"},
		core.Event{Kind: core.EvTextDelta, Text: "body"},
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Title: "body"}},
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Output: "body"}},
		core.Event{Kind: core.EvRequest, Request: &core.Request{Title: "body"}},
		core.Event{Kind: core.EvRequestResolved, Resolution: &core.Resolution{Answers: map[string]string{"a": "body"}}},
		core.Event{Kind: core.EvNotice, Text: "body"},
		core.Event{Kind: core.EvTurnStarted, Text: "body"},
		core.Event{Kind: core.EvTurnCompleted, Text: "body final"},
	)
	want := []SearchHit{
		{"t", 5, "b", "agent", "peer", at, "body second"},
		{"t", 5, "a", "agent", "other", at, "body first"},
		{"t", 4, "", "assistant", "", at, "body final"},
		{"t", 3, "", "assistant", "", at, "body interim"},
		{"t", 2, "", "user", "", at, "body message"},
		{"t", 1, "m1", "user", "", at, "body user"},
	}
	if got := search(t, d, "body", "", 0, 0); !reflect.DeepEqual(got.Hits, want) {
		t.Fatalf("got %+v", got)
	}
	for _, q := range []string{"lumi-message", "replyhint", "note", "internal", "other"} {
		if got := search(t, d, q, "", 0, 0); len(got.Hits) != 0 {
			t.Errorf("%q: %+v", q, got)
		}
	}
}

func TestSearchPaging(t *testing.T) {
	d := searchDB(t)
	a, b := core.NewThreadID(), core.NewThreadID()
	e := core.Event{Kind: core.EvMessage, Text: "needle"}
	events := make([]core.Event, 101)
	for i := range events {
		events[i] = e
	}
	appendEvents(t, d, a, events...)
	appendEvents(t, d, b, e)
	p := search(t, d, "needle", "", 0, 0)
	if len(p.Hits) != 30 || p.Hits[0].Thread != b || p.Hits[29].Seq != 73 || p.Cursor == 0 {
		t.Fatal(p)
	}
	appendEvents(t, d, b, e)
	next := search(t, d, "needle", "", p.Cursor, 100)
	if next.Cursor != 0 || len(next.Hits) != 72 || next.Hits[0].Seq != 72 || next.Hits[71].Seq != 1 {
		t.Fatal(next)
	}
	first := search(t, d, "needle", a, 0, 500)
	if len(first.Hits) != 100 || first.Hits[0].Thread != a || first.Hits[0].Seq != 101 || first.Cursor == 0 {
		t.Fatal(first)
	}
	last := search(t, d, "needle", a, first.Cursor, 1)
	if len(last.Hits) != 1 || last.Hits[0].Seq != 1 || last.Cursor != 0 {
		t.Fatal(last)
	}
	if got := search(t, d, "needle", core.NewThreadID(), 0, 0); len(got.Hits) != 0 {
		t.Fatal(got)
	}
}

func TestSearchLateEvent(t *testing.T) {
	d := searchDB(t)
	now := time.Now().UTC()
	appendEvents(t, d, "b", core.Event{Kind: core.EvMessage, Text: "newer match", At: now})
	appendEvents(t, d, "a", core.Event{
		Kind: core.EvInput, Origin: core.OriginAgent, At: now.Add(-time.Microsecond),
		Delivered: []core.Delivered{{From: "peer", Text: "first match"}, {From: "peer", Text: "second match"}},
	})
	p := search(t, d, "match", "", 0, 1)
	if len(p.Hits) != 1 || p.Hits[0].Thread != "b" {
		t.Fatal(p)
	}
	p = search(t, d, "match", "", p.Cursor, 2)
	if len(p.Hits) != 2 || p.Hits[0].Snippet != "second match" || p.Hits[1].Snippet != "first match" || p.Cursor != 0 {
		t.Fatal(p)
	}
}

func TestSearchRollback(t *testing.T) {
	d := searchDB(t)
	if _, err := d.Exec("CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT,'disk failure'); END"); err != nil {
		t.Fatal(err)
	}
	records := []Record{{Topic: "thread/a", Data: JSON(core.Event{Kind: core.EvMessage, Text: "rollback"})}}
	if err := d.Commit(State{}, State{}, nil, records, "cmd", []byte("result")); err == nil {
		t.Fatal("commit succeeded")
	}
	if p := search(t, d, "rollback", "", 0, 0); len(p.Hits) > 0 {
		t.Fatal("indexed uncommitted event", p)
	}
}

func TestSearchDelegationAndAsyncAnswers(t *testing.T) {
	d := searchDB(t)
	q := &core.Request{ID: "q", Kind: core.RequestQuestion, Async: true, Questions: []core.Question{{ID: "color", Text: "Color?"}, {ID: "private", Text: "Token?", Secret: true}}}
	appendEvents(t, d, "c",
		core.Event{Kind: core.EvSent, Text: "sending label", To: "p"},
		core.Event{Kind: core.EvRequestResolved, Request: q, Resolution: &core.Resolution{By: "p", Answers: map[string]string{"color": "purple", "private": "private-example"}}},
		core.Event{Kind: core.EvInput, Origin: core.OriginAgent, Delivered: []core.Delivered{{Kind: "answer", From: "p", Text: "purple"}, {Kind: "message", From: "p", ID: "m", Text: "fresh"}}},
		core.Event{Kind: core.EvRequestResolved, Request: q, Resolution: &core.Resolution{Answers: map[string]string{"color": "orchid"}}},
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, AnswerTo: "c/q", Text: "orchid"})
	for i, word := range []string{"label", "purple", "fresh", "orchid"} {
		hits := search(t, d, word, "c", 0, 0).Hits
		if len(hits) != 1 || hits[0].Seq != int64(i+1) || word == "purple" && hits[0].Sender != "p" {
			t.Fatal(word, hits)
		}
	}
	if hits := search(t, d, "private-example", "", 0, 0).Hits; len(hits) != 0 {
		t.Fatal(hits)
	}
}

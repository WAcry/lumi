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

func appendText(t *testing.T, d *DB, id core.ThreadID, role, text string) {
	t.Helper()
	e := core.Event{Kind: core.EvMessage, Text: text}
	if role == "user" {
		e.Kind, e.Origin = core.EvInput, core.OriginUser
	}
	appendEvents(t, d, id, e)
}

func searchScope(thread core.ThreadID) []Segment {
	return []Segment{{Thread: thread, Through: math.MaxInt64}}
}

func search(t *testing.T, d *DB, query string, thread core.ThreadID, cursor int64, limit int) SearchPage {
	t.Helper()
	p, err := d.SearchThread(t.Context(), query, searchScope(thread), cursor, limit)
	if err != nil || p.Hits == nil {
		t.Fatalf("%q: %+v, %v", query, p, err)
	}
	return p
}

// find returns the ids of the conversations in order.
func find(t *testing.T, d *DB, query string, threads ...Candidate) []Conversation {
	t.Helper()
	p, err := d.Search(t.Context(), query, threads, 0)
	if err != nil || p.Conversations == nil || p.More {
		t.Fatalf("%q: %+v, %v", query, p, err)
	}
	return p.Conversations
}

func order(found []Conversation) string {
	var ids []string
	for _, c := range found {
		ids = append(ids, string(c.Hit.Thread))
	}
	return strings.Join(ids, " ")
}

func TestSearchTerms(t *testing.T) {
	d := searchDB(t)
	const text = "检查消息记录，搜索结果按时间排序。ひらがな カタカナ 한국어 Go语言Server Café. foo-bar \"quote\""
	appendText(t, d, "thr_test", "", text)
	c := Candidate{ID: "thr_test"}
	for _, q := range []string{
		"索", "搜索", "索结果", "搜索结果", "らが", "タカ", "국어",
		"gO语言Ser", "语言SERVER", "cafe", "SERv", " foo-b\t  检查", `foo"bar`,
		`"quote"`, `... *** :: () " foo`, "结果\n消息", "消息 ， 排序", "消息 x",
	} {
		if p := find(t, d, q, c); len(p) != 1 || p[0].Hit.Snippet != text || p[0].Count != 1 {
			t.Errorf("%q: %+v", q, p)
		}
	}
	for _, q := range []string{
		"", " ...，。", `" () -* :^`, "消果", "foo notpresent", "erver", "thr_test", "s", "foo-1",
		`absent OR foo`, `foo NOT absent`, `foo"*) OR body:("bar`, `NEAR(foo)`, `"quoted`,
	} {
		if p := find(t, d, q, c); len(p) != 0 {
			t.Errorf("%q: %+v", q, p)
		}
	}
	if p := find(t, d, "搜索"); len(p) != 0 {
		t.Error("found a conversation the caller doesn't know", p)
	}
}

func TestSearchIdentifiers(t *testing.T) {
	d := searchDB(t)
	const text = "Call createThreadStore from src/renderer/threadStore.ts over HTTPServer, see max_row_count. 用useLayout布局"
	appendText(t, d, "t", "", text)
	blob := strings.Repeat("aB", 40)
	appendText(t, d, "t", "", "data "+blob)
	for q, want := range map[string]string{
		"store": "Store from", "STORE": "Store from", "threadstore": "ThreadStore from", "createthread": "createThreadStore",
		"store.ts": "Store.ts", "renderer/threadS": "renderer/threadStore", "server": "Server,", "httpserver": "HTTPServer",
		"row": "row_count", "max_row": "max_row", "layout布局": "Layout布局", "layout": "Layout布局",
	} {
		p := search(t, d, q, "t", 0, 0)
		if len(p.Hits) != 1 || p.Hits[0].Seq != 1 {
			t.Errorf("%q: %+v", q, p)
		}
		all := pieces(text)
		at := searchTerms(q)[0].find(all)
		if len(at) == 0 || !strings.HasPrefix(text[all[at[0]].at:], want) {
			t.Errorf("%q is at %v, want %q", q, at, want)
		}
	}
	for _, q := range []string{"tore", "hreadstore", "ttpserver", "bab"} {
		if p := search(t, d, q, "t", 0, 0); len(p.Hits) != 0 {
			t.Errorf("%q: %+v", q, p)
		}
	}
	if p := search(t, d, blob[:30], "t", 0, 0); len(p.Hits) != 1 {
		t.Error("lost a long word", p)
	}
}

func TestSearchKeepsIdentifiersApart(t *testing.T) {
	d := searchDB(t)
	appendText(t, d, "t", "", "threadStore, then other words before barServer and createFooBar.ts")
	for _, q := range []string{"store.bar", "server.create", "bar.foobar", "ts.foobar"} {
		if p := search(t, d, q, "t", 0, 0); len(p.Hits) != 0 {
			t.Errorf("%q: %+v", q, p)
		}
	}
	for _, q := range []string{"thread.store", "store", "foobar", "bar.ts"} {
		if p := search(t, d, q, "t", 0, 0); len(p.Hits) != 1 {
			t.Errorf("lost %q", q)
		}
	}
}

func TestSearchLongPaste(t *testing.T) {
	d := searchDB(t)
	line := "把运费放进结算页，默认走标准快递。"
	appendText(t, d, "t", "user", strings.Repeat(line, 800))
	c := Candidate{ID: "t"}
	if p := find(t, d, strings.Repeat(line, 700), c); len(p) != 1 {
		t.Fatal("lost a long paste", p)
	}
	if p := find(t, d, strings.Repeat("missing words ", 1000)+line, c); len(p) != 0 {
		t.Fatal(p)
	}
	for _, q := range []string{strings.Repeat(line, 700), strings.Repeat("词 a ", 500)} {
		if b := beginning(q); utf8.RuneCountInString(b) > 300 || len(strings.Fields(b)) > 16 || !strings.HasPrefix(q, b) {
			t.Fatalf("%q", b)
		}
	}
}

func TestSearchRanking(t *testing.T) {
	d := searchDB(t)
	now := time.Now()
	add := func(id, name string, minutes int, messages ...string) Candidate {
		for _, m := range messages {
			role, text, _ := strings.Cut(m, ":")
			appendText(t, d, core.ThreadID(id), role, text)
		}
		return Candidate{ID: core.ThreadID(id), Name: name, Cwd: `C:\work\orders-api`, Activity: now.Add(-time.Duration(minutes) * time.Minute)}
	}
	archived := add("archived", "", 0, "user:the retry key")
	archived.Archived = true
	all := []Candidate{
		add("spread", "", 1, "user:retry it", "a:the key is stored"),
		add("named", "Retry shipments", 2, "a:no", "a:the key is stored", "user:the key?"),
		add("apart", "", 3, "user:the key for each retry"),
		add("row", "", 5, "a:a retry key", "a:key and retry", "a:retry"),
		add("newer", "", 4, "a:a retry key"),
		add("asked", "", 90, "user:one retry key"),
		add("half", "", 0, "user:retry"),
		archived,
	}
	found := find(t, d, "retry key", all...)
	if got := order(found); got != "asked newer row archived apart named spread" {
		t.Fatal(got)
	}
	for i, want := range []struct {
		count   int
		snippet string
	}{{1, "one retry key"}, {1, "a retry key"}, {2, "a retry key"}, {1, "the retry key"}, {1, "the key for each retry"}, {2, "the key?"}, {2, "retry it"}} {
		if c := found[i]; c.Count != want.count || c.Hit.Snippet != want.snippet {
			t.Errorf("%d: %+v", i, c)
		}
	}
	// A directory can supply a term, but not the only match.
	if got := order(find(t, d, "work/orders stored", all...)); got != "spread named" {
		t.Error(got)
	}
	if got := find(t, d, "shipments orders", all...); len(got) != 0 {
		t.Error(got)
	}
	page, err := d.Search(t.Context(), "retry", all, 3)
	if err != nil || !page.More || order(page.Conversations) != "half spread apart" {
		t.Error(page, err)
	}
	// Its own list falls back to messages with any of the terms.
	if p := search(t, d, "retry key", "spread", 0, 0); len(p.Hits) != 2 || p.Count != 2 || p.Hits[0].Seq != 2 {
		t.Error(p)
	}
	if p := search(t, d, "retry key", "row", 0, 0); len(p.Hits) != 2 || p.Count != 2 {
		t.Error(p)
	}
}

func TestSearchNearCJK(t *testing.T) {
	d := searchDB(t)
	appendText(t, d, "near", "", "搜索好像不太准，地图画面中")
	appendText(t, d, "exact", "", "搜索不准")
	appendText(t, d, "far", "", "搜索"+strings.Repeat("长", 20)+"不准")
	near, exact, far := Candidate{ID: "near"}, Candidate{ID: "exact"}, Candidate{ID: "far"}
	for q, want := range map[string]string{
		"搜索不准": "exact near", "搜索 不准": "exact far near", "不准": "exact far", "索搜": "", "画中画": "",
	} {
		if got := order(find(t, d, q, near, exact, far)); got != want && got != strings.Replace(want, "exact far", "far exact", 1) {
			t.Errorf("%q: %s", q, got)
		}
	}
	// A phrase without spaces is taken apart where the messages suggest it.
	appendText(t, d, "apart", "user", "鼠标停上去能看一眼吗")
	appendText(t, d, "apart", "", "停留后弹出卡片")
	apart := Candidate{ID: "apart", Name: "悬停预览"}
	page, err := d.Search(t.Context(), "鼠标停留预览", []Candidate{near, apart}, 0)
	if err != nil || page.Query != "鼠标停 留 预览" || order(page.Conversations) != "apart" || page.Conversations[0].Score != matchNamed<<1|1 {
		t.Error(page, err)
	}
	if got := find(t, d, "鼠标键盘预览", near, apart); len(got) != 0 {
		t.Error(got)
	}
	text := strings.Repeat("开头", 100) + "搜索。" + strings.Repeat("开头", 20) + "搜索好像不太准。" + strings.Repeat("结尾", 100)
	if got := snippet(text, searchTerms("搜索不准")); !strings.HasPrefix(string([]rune(got)[60:]), "搜索好像不太准") {
		t.Error(got)
	}
}

func TestSearchSnippet(t *testing.T) {
	const source = "👋  中  文  \t文\n  "
	const needle = "CAFÉ-Bar  中文"
	text := "subcafe " + strings.Repeat(source, 20) + needle + strings.Repeat("尾", 220)
	for _, q := range []string{"cafe", "cafe.ba", "尾 caf", "尾尾"} {
		s := snippet(text, searchTerms(q))
		if utf8.RuneCountInString(s) != 200 || !strings.HasPrefix(s, "…") || !strings.HasSuffix(s, "…") ||
			!strings.Contains(text, strings.Trim(s, "…")) || (q != "尾尾" && !strings.HasPrefix(string([]rune(s)[60:]), needle)) {
			t.Errorf("%q: %q", q, s)
		}
	}
	// Prefer the place where the terms meet over the first of them.
	text = "retry " + strings.Repeat("filler ", 60) + "store the key before a retry"
	if s := snippet(text, searchTerms("retry key")); !strings.HasSuffix(s, "store the key before a retry") {
		t.Error(s)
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
	if got := search(t, d, "body", "t", 0, 0); !reflect.DeepEqual(got.Hits, want) {
		t.Fatalf("got %+v", got)
	}
	for _, q := range []string{"lumi-message", "replyhint", "note", "internal", "other"} {
		if got := search(t, d, q, "t", 0, 0); len(got.Hits) != 0 {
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
	p := search(t, d, "needle", a, 0, 0)
	if len(p.Hits) != 30 || p.Hits[0].Seq != 101 || p.Hits[29].Seq != 72 || p.Cursor == 0 || p.Count != 101 {
		t.Fatal(p)
	}
	appendEvents(t, d, a, e)
	next := search(t, d, "needle", a, p.Cursor, 100)
	if next.Cursor != 0 || len(next.Hits) != 71 || next.Hits[0].Seq != 71 || next.Hits[70].Seq != 1 || next.Count != 0 {
		t.Fatal(next)
	}
	first := search(t, d, "needle", a, 0, 500)
	if len(first.Hits) != 100 || first.Hits[0].Thread != a || first.Hits[0].Seq != 102 || first.Cursor == 0 {
		t.Fatal(first)
	}
	last := search(t, d, "needle", a, first.Cursor, 2)
	if len(last.Hits) != 2 || last.Hits[1].Seq != 1 || last.Cursor != 0 {
		t.Fatal(last)
	}
	if got := search(t, d, "needle", core.NewThreadID(), 0, 0); len(got.Hits) != 0 {
		t.Fatal(got)
	}
}

// A page continues the list it came from, whatever arrives in between.
func TestSearchPagingKeepsItsTerms(t *testing.T) {
	d := searchDB(t)
	appendText(t, d, "t", "", "alpha")
	appendText(t, d, "t", "", "bravo")
	p := search(t, d, "alpha bravo", "t", 0, 1)
	if p.Count != 2 || len(p.Hits) != 1 || p.Hits[0].Seq != 2 || p.Cursor == 0 {
		t.Fatal(p)
	}
	appendText(t, d, "t", "", "alpha bravo")
	if p = search(t, d, "alpha bravo", "t", p.Cursor, 1); len(p.Hits) != 1 || p.Hits[0].Seq != 1 || p.Cursor != 0 {
		t.Fatal(p)
	}
}

func TestSearchSaysWhenThereAreMore(t *testing.T) {
	d := searchDB(t)
	appendText(t, d, "a", "", "alpha bravo")
	appendText(t, d, "b", "", "alpha")
	appendText(t, d, "b", "", "bravo")
	for limit, more := range map[int]bool{1: true, 2: false} {
		p, err := d.Search(t.Context(), "alpha bravo", []Candidate{{ID: "a"}, {ID: "b"}}, limit)
		if err != nil || len(p.Conversations) != limit || p.More != more {
			t.Fatal(limit, p, err)
		}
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
	if p := search(t, d, "rollback", "a", 0, 0); len(p.Hits) > 0 {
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
	if hits := search(t, d, "private-example", "c", 0, 0).Hits; len(hits) != 0 {
		t.Fatal(hits)
	}
}

func TestSearchCompletedCommands(t *testing.T) {
	d := searchDB(t)
	at := time.Now().UTC()
	title := &core.ToolCall{Name: "Bash", Title: "Bash: git status --short", Status: "ok"}
	cmd := &core.ToolCall{Name: "commandExecution", Status: "ok", Command: "echo " + strings.Repeat("内容", 200) + " && git diff 结算.go"}
	cmd.Title = "Shell: " + cmd.Command
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvToolStarted, At: at, ItemID: "a", Tool: &core.ToolCall{Name: "Bash", Title: title.Title}},
		core.Event{Kind: core.EvToolCompleted, At: at, ItemID: "a", Tool: title},
		core.Event{Kind: core.EvToolCompleted, At: at, ItemID: "b", Tool: cmd.Preview()},
		core.Event{Kind: core.EvToolCompleted, At: at, ItemID: "c", Tool: &core.ToolCall{
			Name: "PowerShell", Status: "error", Command: "git show HEAD", Title: "PowerShell: git show HEAD"}},
	)
	hits := search(t, d, "git", "t", 0, 0).Hits
	if len(hits) != 3 {
		t.Fatal(hits)
	}
	for i, h := range hits {
		if h.Seq != int64(4-i) || h.Role != "command" || h.Message != "" || h.Sender != "" || h.At != at {
			t.Fatal(h)
		}
	}
	if hits[0].Snippet != "git show HEAD" || !strings.HasSuffix(hits[1].Snippet, "git diff 结算.go") || hits[2].Snippet != title.Title {
		t.Fatal(hits)
	}
}

func TestSearchChangedPaths(t *testing.T) {
	d := searchDB(t)
	dir := "C:\\项目\\" + strings.Repeat("很长的目录\\", 50)
	call := core.ToolCall{Name: "fileChange", Status: "ok", Title: "Edit: " + dir + "旧名称.ts", Changes: []core.FileChange{
		{Kind: "update", Path: dir + "旧名称.ts", MoveTo: dir + "新名称.ts"},
		{Kind: "add", Path: "src/added.ts"},
		{Kind: "delete", Path: "src/removed.ts"},
	}}
	appendEvents(t, d, "t", core.Event{Kind: core.EvToolCompleted, Tool: call.Preview()})
	for _, q := range []string{"旧名称.ts", "新名称.ts", "added.ts", "removed.ts", "名称"} {
		hits := search(t, d, q, "t", 0, 0).Hits
		if len(hits) != 1 || hits[0].Role != "file" || hits[0].Seq != 1 || hits[0].Message != "" ||
			!strings.Contains(hits[0].Snippet, q) || utf8.RuneCountInString(hits[0].Snippet) > 200 {
			t.Errorf("%q: %+v", q, hits)
		}
	}
	for _, name := range []string{"Edit", "Write", "MultiEdit", "NotebookEdit"} {
		appendEvents(t, d, "t", core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{
			Name: name, Status: "ok", Changes: []core.FileChange{{Path: name + ".ipynb"}}}})
	}
	if hits := search(t, d, "ipynb", "t", 0, 0).Hits; len(hits) != 4 {
		t.Fatal(hits)
	}
}

func TestSearchActivityPrivacy(t *testing.T) {
	d := searchDB(t)
	permission := &core.Request{Kind: core.RequestPermission, Tool: "Bash", Title: "Bash: private", Detail: "private"}
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvRequest, Request: permission},
		core.Event{Kind: core.EvRequestResolved, Request: permission, Resolution: &core.Resolution{Message: "private"}},
		core.Event{Kind: core.EvReasoning, Text: "private"},
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Name: "Bash", Command: "private"}},
		core.Event{Kind: core.EvToolCompleted},
	)
	for _, call := range []core.ToolCall{
		{Name: "Bash", Status: "ok", Title: "Bash"},
		{Name: "Bash", Status: "ok", Title: "Bash: "},
		{Name: "commandExecution", Status: "ok", Title: "Shell:"},
		{Name: "Bash", Status: "denied", Command: "private"},
		{Name: "PowerShell", Status: "ok", Command: "echo visible", Title: "private", Output: "private", OutputTail: "private"},
		{Name: "mcpToolCall", Status: "ok", Title: "private", Command: "private", Output: "private"},
		{Name: "mcp__example__run", Status: "ok", Title: "mcp__example__run: private"},
		{Name: "Read", Status: "ok", Title: "Read: private"},
		{Name: "Edit", Status: "ok", Title: "Edit: private"},
		{Name: "fileChange", Status: "error", Title: "Edit: private", Changes: []core.FileChange{{Path: "private"}}},
		{Name: "fileChange", Status: "ok", Title: "private", Changes: []core.FileChange{{Path: "visible.go", Diff: "+private"}}},
	} {
		appendEvents(t, d, "t", core.Event{Kind: core.EvToolCompleted, Tool: &call, Text: "private", ItemID: "private"})
	}
	for _, q := range []string{"private", "Bash", "Shell"} {
		if hits := search(t, d, q, "t", 0, 0).Hits; len(hits) != 0 {
			t.Fatal(q, hits)
		}
	}
	if hits := search(t, d, "visible", "t", 0, 0).Hits; len(hits) != 2 {
		t.Fatal(hits)
	}
}

func TestSearchActivityBranchPaging(t *testing.T) {
	d := searchDB(t)
	command := &core.ToolCall{Name: "Bash", Status: "ok", Command: "cat shipping.ts"}
	appendEvents(t, d, "source",
		core.Event{Kind: core.EvMessage, Text: "shipping"},
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Name: "Edit", Status: "ok", Changes: []core.FileChange{{Path: "shipping.ts"}}}},
		core.Event{Kind: core.EvToolStarted, ItemID: "a", Tool: command},
		core.Event{Kind: core.EvToolCompleted, ItemID: "a", Tool: command},
	)
	appendEvents(t, d, "branch", core.Event{Kind: core.EvToolCompleted, Tool: command})
	scope := []Segment{{Thread: "branch", Offset: 3, Through: 1}, {Thread: "source", Through: 3}}
	var cursor int64
	for _, want := range []SearchHit{
		{Thread: "branch", Seq: 1, Role: "command", Snippet: "cat shipping.ts"},
		{Thread: "source", Seq: 2, Role: "file", Snippet: "shipping.ts"},
		{Thread: "source", Seq: 1, Role: "assistant", Snippet: "shipping"},
	} {
		p, err := d.SearchThread(t.Context(), "shipping", scope, cursor, 1)
		if err != nil || len(p.Hits) != 1 || p.Hits[0] != want {
			t.Fatalf("want %+v, got %+v, %v", want, p, err)
		}
		cursor = p.Cursor
	}
	// Inherited messages count once, at their source.
	found := find(t, d, "shipping", Candidate{ID: "source"}, Candidate{ID: "branch"})
	if cursor != 0 || len(found) != 2 || found[0].Count+found[1].Count != 4 {
		t.Fatal(cursor, found)
	}
}

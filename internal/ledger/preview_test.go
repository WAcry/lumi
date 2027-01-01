package ledger

import (
	"strconv"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func checkPreview(t *testing.T, d *DB, want ThreadPreview) {
	t.Helper()
	got, err := d.Preview(t.Context(), "t")
	if err != nil || got != want {
		t.Fatalf("preview: got %+v, %v, want %+v", got, err, want)
	}
}

func TestPreviewLatestExchange(t *testing.T) {
	d := searchDB(t)
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "old question"},
		core.Event{Kind: core.EvMessage, Text: "old answer"},
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Title: "old activity"}},
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "new question"},
	)
	checkPreview(t, d, ThreadPreview{User: "new question"})
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvMessage, Text: "first update"},
		core.Event{Kind: core.EvMessage, Text: "  latest update\n"},
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Title: "Read: example.go"}},
		core.Event{Kind: core.EvReasoning, Text: "reasoning"},
		core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestPermission, Title: "approval", Detail: "private"}},
		core.Event{Kind: core.EvRequestResolved, Request: &core.Request{Kind: core.RequestQuestion,
			Questions: []core.Question{{Secret: true, ID: "s", Text: "secret question"}}},
			Resolution: &core.Resolution{Answers: map[string]string{"s": "secret answer"}}},
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, AnswerTo: "t/request", Text: "late answer"},
		core.Event{Kind: core.EvNotice, Origin: core.OriginUser, Text: "undelivered", Error: "rejected"},
	)
	checkPreview(t, d, ThreadPreview{User: "new question", Assistant: "latest update", Activity: "Read: example.go"})
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Title: "Edit", Status: "ok", Output: "output",
			Changes: []core.FileChange{{Path: "old.go", MoveTo: `C:\dir\新文件.go`, Diff: "diff"}}}},
	)
	checkPreview(t, d, ThreadPreview{User: "new question", Assistant: "latest update", Activity: "新文件.go"})
	appendEvents(t, d, "t", core.Event{Kind: core.EvMessage, Text: "final"})
	checkPreview(t, d, ThreadPreview{User: "new question", Assistant: "final"})
	appendEvents(t, d, "t", core.Event{Kind: core.EvInput, Origin: core.OriginUser, Parts: []core.Part{{Kind: core.PartImage}}})
	checkPreview(t, d, ThreadPreview{})
}

func TestPreviewKeepsExchangesTogether(t *testing.T) {
	d := searchDB(t)
	say := func(n int) {
		text := strconv.Itoa(n)
		appendEvents(t, d, "t", core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: text}, core.Event{Kind: core.EvMessage, Text: text})
	}
	say(0)
	done := make(chan bool)
	go func() {
		defer close(done)
		for n := range 300 {
			say(n)
		}
	}()
	for {
		if p, err := d.Preview(t.Context(), "t"); err != nil || p.User != p.Assistant {
			t.Errorf("%+v, %v", p, err)
			<-done
		}
		select {
		case <-done:
			return
		default:
		}
	}
}

func TestPreviewDelegatedTask(t *testing.T) {
	d := searchDB(t)
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvInput, Origin: core.OriginAgent, Text: "framed input", Delivered: []core.Delivered{
			{From: "parent", Kind: "task", Text: "earlier"},
			{From: "parent", Kind: "task", Text: "latest task"},
			{From: "lumi", Kind: "note", Text: "note"},
		}},
		core.Event{Kind: core.EvMessage, Text: "progress"},
		core.Event{Kind: core.EvInput, Origin: core.OriginAgent, Text: "framed answer", Delivered: []core.Delivered{
			{From: "other", Kind: "answer", Text: "answer"},
			{From: "other", Kind: "question", Text: "question"},
		}},
		core.Event{Kind: core.EvInput, Origin: core.OriginLumi, Text: "resume"},
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Output: "output", OutputTail: "tail", Command: "command"}},
	)
	checkPreview(t, d, ThreadPreview{User: "latest task", Assistant: "progress"})
}

func TestPreviewToolLabels(t *testing.T) {
	d := searchDB(t)
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Name: "mcp__example__run", Title: "mcp__example__run: private"}},
	)
	checkPreview(t, d, ThreadPreview{Activity: "mcp__example__run"})
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Name: "Edit", Title: "Edit: private.go"}},
		core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Name: "Edit", Title: "Edit: private.go", Status: "denied",
			Changes: []core.FileChange{{Path: "private.go"}}}},
	)
	checkPreview(t, d, ThreadPreview{Activity: "Edit"})
}

func TestPreviewLimits(t *testing.T) {
	d := searchDB(t)
	long := strings.Repeat("🚀", 10000)
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: long},
		core.Event{Kind: core.EvMessage, Text: long},
		core.Event{Kind: core.EvToolStarted, Tool: &core.ToolCall{Title: long}},
	)
	checkPreview(t, d, ThreadPreview{
		User: strings.Repeat("🚀", 399) + "…", Assistant: strings.Repeat("🚀", 1599) + "…", Activity: strings.Repeat("🚀", 119) + "…",
	})
	events := make([]core.Event, 160)
	for i := range events {
		events[i].Kind = core.EvUsage
	}
	// The prompt of a long turn stays, however far back its last words are.
	appendEvents(t, d, "t", events...)
	checkPreview(t, d, ThreadPreview{User: strings.Repeat("🚀", 399) + "…"})
	appendEvents(t, d, "t",
		core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "outside byte window"},
		core.Event{Kind: core.EvNotice, Text: strings.Repeat("x", 4<<20)},
		core.Event{Kind: core.EvMessage, Text: "still recent"},
	)
	checkPreview(t, d, ThreadPreview{User: "outside byte window", Assistant: "still recent"})
}

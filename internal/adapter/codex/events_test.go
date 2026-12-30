package codex

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func testSession() *session {
	i := &instance{sessions: make(map[string]*session)}
	s := &session{instance: i, spec: core.SessionSpec{NativeID: "s"}, events: make(chan core.Event, 32), finals: make(map[string]string),
		children: make(map[string]childTurn), offsets: make(map[string]int), requests: make(map[string]*request)}
	i.sessions["s"] = s
	return s
}

func next(t *testing.T, s *session, kind core.EventKind) core.Event {
	t.Helper()
	select {
	case e := <-s.Events():
		if e.Kind != kind || e.At.IsZero() {
			t.Fatalf("expected %s, got %+v", kind, e)
		}
		return e
	default:
		t.Fatalf("no %s event", kind)
		return core.Event{}
	}
}

func feed(s *session, method, fields string) {
	feedThread(s, "s", method, fields)
}

func feedThread(s *session, thread, method, fields string) {
	s.instance.dispatch(packet{Method: method, Params: json.RawMessage(fmt.Sprintf(`{"threadId":%q,"turnId":"t",%s}`, thread, fields))})
}

func TestSelfTurnAndStream(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t","status":"inProgress"}`)
	feed(s, "item/started", `"item":{"type":"reasoning"}`)
	if e := next(t, s, core.EvTurnStarted); e.Origin != core.OriginSelf || e.TurnID != "t" {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		id, text string
		offset   int
	}{{"a", "好", 0}, {"b", "x", 0}, {"a", "!", 3}} {
		feed(s, "item/agentMessage/delta", fmt.Sprintf(`"itemId":%q,"delta":%q`, tc.id, tc.text))
		e := next(t, s, core.EvTextDelta)
		if e.Offset != tc.offset || e.Text != tc.text || e.ItemID != tc.id {
			t.Fatal(e)
		}
	}
	feed(s, "item/completed", `"item":{"type":"agentMessage","id":"a","text":"好!"}`)
	feed(s, "item/completed", `"item":{"type":"agentMessage","id":"b","text":"x"}`)
	next(t, s, core.EvMessage)
	if e := next(t, s, core.EvMessage); e.Text != "x" || e.ItemID != "b" {
		t.Fatal(e)
	}
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed","items":[]}`)
	if e := next(t, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || e.Text != "x" || s.currentTurn() != "" {
		t.Fatal(e)
	}
	feed(s, "turn/started", `"turn":{"id":"u","items":[{"type":"reasoning"}]}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "error", `"error":{"message":"quota"}`)
	if e := next(t, s, core.EvNotice); e.Error != "quota" {
		t.Fatal(e)
	}
	feed(s, "turn/completed", `"turn":{"id":"u","status":"failed","error":{"message":"quota"}}`)
	if e := next(t, s, core.EvTurnCompleted); e.Text != "" || e.Outcome != core.OutcomeFailed || e.Error != "quota" {
		t.Fatal(e)
	}
}

func TestPlainThreadLateCompletion(t *testing.T) {
	for _, order := range []string{"ab", "ba"} {
		t.Run(order, func(t *testing.T) {
			s := testSession()
			feed(s, "turn/started", `"turn":{"id":"a"}`)
			next(t, s, core.EvTurnStarted)
			late := &submission{turn: "a", ack: make(chan error, 1)}
			s.inputs = []*submission{late}
			s.requests["q"] = &request{id: "q", ThreadID: "s", TurnID: "a"}
			s.notify("item/completed", notification{TurnID: "a", Item: item{Type: "agentMessage", Text: "a's answer"}})
			next(t, s, core.EvMessage)
			feed(s, "turn/started", `"turn":{"id":"b"}`)
			next(t, s, core.EvTurnStarted)
			for _, id := range order {
				feed(s, "turn/completed", fmt.Sprintf(`"turn":{"id":"%c","status":"completed"}`, id))
				if id == 'a' {
					next(t, s, core.EvRequestResolved)
					if len(late.ack) != 1 || <-late.ack == nil || len(s.inputs) != 0 {
						t.Fatal("unconfirmed input survived its turn")
					}
				} else if e := next(t, s, core.EvTurnCompleted); e.TurnID != "b" || e.Text != "" {
					t.Fatal(e)
				}
				if len(s.events) != 0 {
					t.Fatal("unexpected event", <-s.events)
				}
			}
			if len(s.finals) != 0 || s.currentTurn() != "" || s.latestTurn != "b" {
				t.Fatal("wrong turn state after both completions")
			}
		})
	}
}

func TestFinalAnswerPhase(t *testing.T) {
	s := testSession()
	for _, want := range []string{"", "answer"} {
		feed(s, "turn/started", `"turn":{"id":"t"}`)
		next(t, s, core.EvTurnStarted)
		message := func(phase, text string) {
			t.Helper()
			feed(s, "item/completed", fmt.Sprintf(`"item":{"type":"agentMessage","phase":%q,"text":%q}`, phase, text))
			if e := next(t, s, core.EvMessage); e.Text != text {
				t.Fatal(e)
			}
		}
		message("commentary", "working")
		if want != "" {
			message("final_answer", want)
			message("final_answer", " ")
			message("partial_answer", "partial")
			message("commentary", "more progress")
		}
		feed(s, "turn/completed", `"turn":{"id":"t","status":"completed","items":[{"type":"agentMessage","phase":"commentary","text":"progress"}]}`)
		if e := next(t, s, core.EvTurnCompleted); e.Text != want {
			t.Fatal(e)
		}
	}
}

func TestInputAcknowledgement(t *testing.T) {
	s := testSession()
	marker := core.NewMessageID()
	user := &submission{Input: core.Input{Origin: core.OriginUser, Text: "user", Markers: []core.MessageID{marker}},
		turn: "t", clientID: string(marker), ack: make(chan error, 1)}
	steer := &submission{Input: core.Input{Origin: core.OriginAgent, Text: "reply"}, turn: "t", ack: make(chan error, 1)}
	s.inputs = []*submission{user, steer}
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	fields := fmt.Sprintf(`"item":{"type":"userMessage","id":"u","clientId":%q}`, marker)
	feed(s, "item/started", fields)
	if e := next(t, s, core.EvTurnStarted); e.Origin != core.OriginUser {
		t.Fatal(e)
	}
	feed(s, "item/completed", `"item":{"type":"userMessage","clientId":"other"}`)
	feed(s, "item/completed", `"item":{"type":"functionCallOutput","namespace":"other","kind":"delegation","output":"reply"}`)
	if len(s.events) != 0 {
		t.Fatal("premature acknowledgement")
	}
	feed(s, "item/completed", fields)
	feed(s, "item/completed", fields)
	feed(s, "item/completed", `"item":{"type":"functionCallOutput","namespace":"lumi","kind":"delegation","isSteer":true,"output":"reply"}`)
	if e := next(t, s, core.EvInput); e.Origin != core.OriginUser || e.Markers[0] != marker || e.ItemID != "u" {
		t.Fatal(e)
	}
	if e := next(t, s, core.EvInput); e.Origin != core.OriginAgent || e.Text != "reply" || len(s.inputs) > 0 {
		t.Fatal(e)
	}
	if len(user.ack) != 1 || <-user.ack != nil || len(steer.ack) != 1 || <-steer.ack != nil {
		t.Fatal("missing confirmation")
	}
	s.inputs = []*submission{steer}
	s.exit(errors.New("offline"))
	if len(steer.ack) != 1 || <-steer.ack == nil {
		t.Fatal("pending steer should fail")
	}
	if e := next(t, s, core.EvTurnCompleted); e.Outcome != core.OutcomeInterrupted {
		t.Fatal(e)
	}
	if e := next(t, s, core.EvExited); e.Error == "" {
		t.Fatal(e)
	}
	if _, ok := <-s.Events(); ok {
		t.Fatal("event after exit")
	}
}

func TestToolEvents(t *testing.T) {
	s := testSession()
	for _, tc := range []struct{ fields, title, status, output string }{
		{`"type":"commandExecution","command":"go\ntest","status":"failed","aggregatedOutput":"FAIL"`, "Shell: go test", "error", "FAIL"},
		{`"type":"fileChange","changes":[{"path":"a.go"}],"status":"declined"`, "Edit: a.go", "denied", ""},
		{`"type":"mcpToolCall","server":"lumi","tool":"ping","result":{"content":[{"text":"pong"}]}`, "lumi.ping", "ok", "pong"},
		{`"type":"webSearch","query":"Go test"`, "Search: Go test", "ok", ""},
	} {
		item := `"item":{"id":"call",` + tc.fields + `}`
		feed(s, "item/started", item)
		feed(s, "item/completed", item)
		if e := next(t, s, core.EvToolStarted); e.Tool.Title != tc.title || e.Tool.Status != "" {
			t.Fatal(e.Tool)
		}
		e := next(t, s, core.EvToolCompleted)
		if e.ItemID != "call" || e.Tool.Status != tc.status || e.Tool.Output != tc.output {
			t.Fatal(e.Tool)
		}
	}
	c := item{Type: "commandExecution", AggregatedOutput: strings.Repeat("好", 2000) + "ok"}.toolCall(true)
	if len(c.Output) > 4096 || !utf8.ValidString(c.Output) || !strings.HasSuffix(c.Output, "ok") {
		t.Fatal("invalid output tail")
	}
}

func TestChildStillRunningAtParentCompletion(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "item/started", `"item":{"type":"subAgentActivity","kind":"started","agentThreadId":"child"}`)
	next(t, s, core.EvToolStarted)
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	next(t, s, core.EvTurnCompleted)
	if !s.Busy() || s.currentTurn() != "" {
		t.Fatal("expected an idle parent and a running child")
	}
	feedThread(s, "child", "turn/completed", `"turn":{"id":"first"}`)
	next(t, s, core.EvBackground)
	if s.Busy() || s.instance.owner("child", "") != s {
		t.Fatal("lost ownership or missed completion during startup")
	}
}

func TestLateTurnCompletion(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"new"}`)
	next(t, s, core.EvTurnStarted)
	feedThread(s, "child", "turn/started", `"turn":{"id":"new","rootTurnId":"new"}`)
	s.finals["new"], s.active = "current", true
	for _, thread := range []string{"s", "child"} {
		for _, turn := range []string{"old", "new"} {
			key := thread + turn
			s.requests[key] = &request{id: key, ThreadID: thread, TurnID: turn}
		}
	}
	for _, thread := range []string{"s", "child"} {
		feedThread(s, thread, "turn/completed", `"turn":{"id":"old","status":"completed"}`)
		if e := next(t, s, core.EvRequestResolved); e.Request.ID != thread+"old" {
			t.Fatal(e)
		}
	}
	if len(s.events) != 0 || !s.active || s.currentTurn() != "new" || s.finals["new"] != "current" || !s.Busy() ||
		s.requests["snew"] == nil || s.requests["childnew"] == nil {
		t.Fatal("stale completion disturbed the current turns")
	}
	feed(s, "turn/completed", `"turn":{"id":"new","status":"completed"}`)
	next(t, s, core.EvRequestResolved)
	if e := next(t, s, core.EvTurnCompleted); e.Text != "current" || len(s.requests) != 1 || s.requests["childnew"] == nil {
		t.Fatal(e, s.requests)
	}
	s.instance.dispatch(packet{Method: "thread/closed", Params: json.RawMessage(`{"threadId":"child"}`)})
	next(t, s, core.EvRequestResolved)
	if s.Busy() || len(s.requests) != 0 || s.instance.owner("child", "") != nil {
		t.Fatal("closed child still tracked")
	}
}

func TestChildOwnership(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	feed(s, "item/completed", `"item":{"type":"subAgentActivity","kind":"interacted","agentThreadId":"child"}`)
	if s.instance.owner("child", "") != s || s.Busy() {
		t.Fatal("an interaction should only establish ownership")
	}
	feedThread(s, "child", "turn/started", `"turn":{"id":"first"}`)
	feedThread(s, "child", "turn/completed", `"turn":{"id":"first"}`)
	feed(s, "item/started", `"item":{"type":"subAgentActivity","kind":"started","agentThreadId":"child"}`)
	if s.Busy() {
		t.Fatal("late V2 spawn revived a finished child")
	}
	spawn := `"item":{"type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["nested"]}`
	feedThread(s, "child", "item/completed", spawn)
	if !s.Busy() || s.instance.owner("nested", "") != s {
		t.Fatal("missed nested V1 spawn")
	}
	feedThread(s, "nested", "thread/status/changed", `"status":{"type":"systemError"}`)
	feedThread(s, "child", "item/completed", spawn)
	if s.Busy() || s.instance.owner("nested", "") != s {
		t.Fatal("lost ownership or revived a failed child")
	}
	feedThread(s, "nested", "turn/started", `"turn":{"id":"next"}`)
	if !s.Busy() {
		t.Fatal("lost follow-up")
	}
	feedThread(s, "nested", "thread/status/changed", `"status":{"type":"notLoaded"}`)
	if s.Busy() || s.instance.owner("nested", "") != nil {
		t.Fatal("unloaded child still tracked")
	}
}

func TestBackgroundCommands(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	next(t, s, core.EvTurnStarted)
	a := `"item":{"type":"commandExecution","id":"a"}`
	b := `"item":{"type":"commandExecution","id":"b"}`
	feed(s, "item/started", a)
	feed(s, "item/started", b)
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	feed(s, "item/completed", a)
	feed(s, "item/commandExecution/outputDelta", `"itemId":"b","delta":"output"`)
	next(t, s, core.EvToolStarted)
	next(t, s, core.EvToolStarted)
	next(t, s, core.EvTurnCompleted)
	next(t, s, core.EvToolCompleted)
	next(t, s, core.EvBackground)
	if !s.Busy() {
		t.Fatal("lost second background command")
	}
}

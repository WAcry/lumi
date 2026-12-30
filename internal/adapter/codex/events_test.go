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
	s := &session{instance: i, spec: core.SessionSpec{NativeID: "s"}, events: make(chan core.Event, 32),
		children: make(map[string]string), offsets: make(map[string]int), requests: make(map[string]*request)}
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
	s.instance.dispatch(packet{Method: method, Params: json.RawMessage(`{"threadId":"s","turnId":"t",` + fields + `}`)})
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
	if e := next(t, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || e.Text != "x" || s.turn != "" {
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

func TestBackgroundCommands(t *testing.T) {
	s := testSession()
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

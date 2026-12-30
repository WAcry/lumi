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
		offsets: make(map[string]int), requests: make(map[string]*request)}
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
	feed(s, "turn/started", `"turn":{"id":"new"}`)
	feed(s, "item/completed", b)
	if s.Busy() {
		t.Fatal("late command completion was ignored")
	}
}

func TestUsage(t *testing.T) {
	s := testSession()
	feed(s, "thread/tokenUsage/updated", `"tokenUsage":{"total":{"totalTokens":1000},"last":{"totalTokens":90},"modelContextWindow":4000}`)
	first := next(t, s, core.EvUsage).Usage
	feed(s, "account/rateLimits/updated", `"rateLimits":{"primary":{"usedPercent":33.5,"windowDurationMins":300,"resetsAt":42},"secondary":{"windowDurationMins":10080}}`)
	quota := next(t, s, core.EvUsage)
	if !quota.InstanceWide {
		t.Fatal("quota refresh is unrelated to thread activity")
	}
	u := quota.Usage
	if first.ContextTokens != 90 || first.ContextWindow != 4000 || first.Limits != nil || u.ContextTokens != 90 ||
		len(u.Limits) != 2 || u.Limits[0].Name != "5h" || u.Limits[1].Name != "7d" ||
		u.Limits[0].UsedPct != 33.5 || u.Limits[0].ResetsAt.Unix() != 42 {
		t.Fatal(first, u)
	}
}

func TestRequests(t *testing.T) {
	s := testSession()
	for _, tc := range []struct{ method, fields, reply string }{
		{commandApproval, `"command":"echo test"`, `{"decision":"accept"}`},
		{fileApproval, `"grantRoot":"dir"`, `{"decision":"accept"}`},
		{permissions, `"permissions":{"network":{"enabled":true}}`, `{"permissions":{"network":{"enabled":true}},"scope":"turn"}`},
		{userInput, `"questions":[{"id":"a","question":"Proceed?"},{"id":"b","question":"Proceed?"}]`, `{"answers":{"a":{"answers":["Yes"]},"b":{"answers":["No"]}}}`},
	} {
		p := packet{Method: tc.method, ID: json.RawMessage(`"req"`),
			Params: json.RawMessage(`{"threadId":"s","turnId":"t","itemId":"cmd",` + tc.fields + `}`)}
		s.instance.dispatch(p)
		e := next(t, s, core.EvRequest)
		r := s.requests[string(p.ID)]
		got, err := json.Marshal(r.reply(core.Resolution{Allow: true, Answers: map[string]string{"a": "Yes", "b": "No"}}))
		if err != nil || string(got) != tc.reply || e.Request.ID != r.id || e.ItemID != "cmd" {
			t.Fatalf("%s: got %s, %v", tc.method, got, err)
		}
		feed(s, "serverRequest/resolved", `"requestId":"req"`)
		feed(s, "serverRequest/resolved", `"requestId":"req"`)
		if done := next(t, s, core.EvRequestResolved); done.Request.ID != e.Request.ID || done.Resolution != nil || len(s.events) != 0 {
			t.Fatal(done)
		}
	}
}

func TestResolvedDecision(t *testing.T) {
	s := testSession()
	s.instance.ops = make(chan func())
	s.instance.proc = &process{writeJSON: func(any) error { return nil }}
	s.requests["1"] = &request{id: "approval", method: commandApproval}
	go func() { (<-s.instance.ops)() }()
	if err := s.Resolve(t.Context(), "approval", core.Resolution{Message: "declined"}); err != nil {
		t.Fatal(err)
	}
	e := next(t, s, core.EvRequestResolved)
	if e.Resolution == nil || e.Resolution.Allow || e.Resolution.Message != "declined" {
		t.Fatal(e)
	}
}

func TestNativeMessageAndConcurrentSteer(t *testing.T) {
	s := testSession()
	sub := &submission{Input: core.Input{Text: "from Lumi", Origin: core.OriginUser, Steer: true}, clientID: "mine", turn: "t", ack: make(chan error, 1)}
	s.inputs = []*submission{sub}
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	input := `"item":{"id":"native","type":"userMessage","clientId":"other","content":[{"type":"text","text":"本机"},{"type":"text","text":"second"}]}`
	feed(s, "item/started", input)
	feed(s, "item/completed", input)
	feed(s, "item/completed", input)
	if e := next(t, s, core.EvTurnStarted); e.Origin != core.OriginUser {
		t.Fatal(e)
	}
	if e := next(t, s, core.EvInput); e.Origin != core.OriginUser || e.Text != "本机\nsecond" || len(e.Markers) != 0 || len(s.events) != 0 || len(sub.ack) != 0 {
		t.Fatal(e)
	}
	feed(s, "item/completed", `"item":{"id":"lumi","type":"userMessage","clientId":"mine"}`)
	if e := next(t, s, core.EvInput); e.Text != sub.Text || len(sub.ack) != 1 {
		t.Fatal(e)
	}
}

func TestNativeSteerDuringLumiTurn(t *testing.T) {
	s := testSession()
	sub := &submission{Input: core.Input{Text: "from Lumi", Origin: core.OriginUser}, clientID: "mine", turn: "t", ack: make(chan error, 1)}
	s.inputs = []*submission{sub}
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	feed(s, "item/started", `"item":{"id":"lumi","type":"userMessage","clientId":"mine"}`)
	feed(s, "item/completed", `"item":{"id":"lumi","type":"userMessage","clientId":"mine"}`)
	if e := next(t, s, core.EvTurnStarted); e.Origin != core.OriginUser {
		t.Fatal(e)
	}
	if e := next(t, s, core.EvInput); e.Text != sub.Text || len(sub.ack) != 1 {
		t.Fatal(e)
	}
	// A repeated completion of Lumi's own item is not a native message.
	feed(s, "item/completed", `"item":{"id":"lumi","type":"userMessage","clientId":"mine"}`)
	if len(s.events) != 0 {
		t.Fatal("Lumi's item recorded twice")
	}
	// The person steers from the TUI while the turn runs.
	steer := `"item":{"id":"tui","type":"userMessage","clientId":"tui-1","content":[{"type":"text","text":"also check tests"}]}`
	feed(s, "item/started", steer)
	feed(s, "item/completed", steer)
	feed(s, "item/completed", steer)
	if e := next(t, s, core.EvInput); e.Origin != core.OriginUser || e.Text != "also check tests" || e.ItemID != "tui" || len(e.Markers) != 0 {
		t.Fatal(e)
	}
	if len(s.events) != 0 {
		t.Fatalf("duplicate native input: %d events", len(s.events))
	}
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	next(t, s, core.EvTurnCompleted)
	if len(s.seen) != 0 {
		t.Fatal("seen survives the turn")
	}
	// Late completions must not turn an old steer into new user input.
	feed(s, "item/completed", steer)
	feed(s, "turn/started", `"turn":{"id":"new","items":[{"type":"reasoning"}]}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "item/completed", steer)
	if len(s.events) != 0 {
		t.Fatal("recorded a steer outside its turn")
	}
}

func TestNativeReview(t *testing.T) {
	s := testSession()
	entry := `"item":{"type":"enteredReviewMode","id":"entry"}`
	feed(s, "item/started", entry)
	feed(s, "item/completed", entry)
	feed(s, "turn/started", `"turn":{"id":"delegate"}`)
	prompt := `"item":{"type":"userMessage","id":"prompt","content":[{"type":"text","text":"custom review"}]}`
	feed(s, "item/started", prompt)
	feed(s, "item/completed", prompt)
	feed(s, "item/completed", `"item":{"type":"exitedReviewMode","id":"exit"}`)
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	if e := next(t, s, core.EvTurnStarted); e.TurnID != "t" || e.Origin != core.OriginSelf {
		t.Fatal(e)
	}
	if e := next(t, s, core.EvTurnCompleted); e.TurnID != "t" {
		t.Fatal(e)
	}
	feed(s, "turn/started", `"turn":{"id":"new","items":[{"type":"userMessage","id":"real","content":[{"type":"text","text":"hello"}]}]}`)
	next(t, s, core.EvTurnStarted)
	if e := next(t, s, core.EvInput); e.ItemID != "real" {
		t.Fatal(e)
	}
}

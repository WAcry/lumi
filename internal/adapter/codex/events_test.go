package codex

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
					if len(late.ack) != 1 || !errors.Is(<-late.ack, core.ErrUnconfirmed) || len(s.inputs) != 0 {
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

func TestTerminalReceiptForLateSteer(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"a"}`)
	next(t, s, core.EvTurnStarted)
	message := &submission{Input: core.Input{Origin: core.OriginUser, Steer: true, Text: "user"}, turn: "a", clientID: "user-id", ack: make(chan error, 1)}
	reply := &submission{Input: core.Input{Origin: core.OriginAgent, Steer: true, Text: "reply"}, turn: "a", ack: make(chan error, 1)}
	s.inputs = []*submission{message, reply}
	feed(s, "turn/started", `"turn":{"id":"b"}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "turn/completed", `"turn":{"id":"a","status":"completed","items":[{"type":"userMessage","id":"u","clientId":"user-id"},{"type":"functionCallOutput","id":"r","namespace":"lumi","kind":"delegation","output":"reply"}]}`)
	for _, in := range []*submission{message, reply} {
		if e := next(t, s, core.EvInput); e.TurnID != "a" || e.Text != in.Text || len(in.ack) != 1 || <-in.ack != nil {
			t.Fatalf("terminal receipt: %+v", e)
		}
	}
	if len(s.inputs) != 0 || s.currentTurn() != "b" || len(s.events) != 0 {
		t.Fatal("late receipt disturbed the newer turn")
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
		{`"type":"mcpToolCall","server":"lumi","tool":"thread_models","result":{"content":[],"structuredContent":{"default_harness":"work"}}`, "lumi.thread_models", "ok", `{"default_harness":"work"}`},
		{`"type":"mcpToolCall","server":"demo","tool":"both","result":{"content":[{"text":"summary"}],"structuredContent":{"n":1}}`, "demo.both", "ok", "summary"},
		{`"type":"mcpToolCall","server":"demo","tool":"empty","result":{"content":[],"structuredContent":null}`, "demo.empty", "ok", ""},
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
	if len(c.Output) != 6002 || !utf8.ValidString(c.Output) || !strings.HasSuffix(c.Output, "ok") {
		t.Fatal("output cut before projection")
	}
}

func TestChildStillRunningAtParentCompletion(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t"}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "item/started", `"item":{"type":"subAgentActivity","kind":"started","agentThreadId":"child"}`)
	next(t, s, core.EvAgentInfo)
	next(t, s, core.EvToolStarted)
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	next(t, s, core.EvTurnCompleted)
	if !s.Busy() || s.currentTurn() != "" {
		t.Fatal("expected an idle parent and a running child")
	}
	feedThread(s, "child", "turn/completed", `"turn":{"id":"first"}`)
	if e := next(t, s, core.EvTurnCompleted); e.Agent == nil || e.Agent.ID != "child" {
		t.Fatal(e)
	}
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
	if e := next(t, s, core.EvTurnStarted); e.Agent == nil || e.Agent.ID != "child" {
		t.Fatal(e)
	}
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

func TestAsyncMessageAndQuestion(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"t","status":"inProgress"}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "item/completed", `"item":{"type":"agentMessage","id":"a","delivery":"async","phase":"final_answer","text":"update"}`)
	if got := next(t, s, core.EvMessage); got.Text != "update" {
		t.Fatal(got)
	}
	item := `"item":{"type":"agentMessage","id":"call1","delivery":"async","phase":"final_answer","text":"Where?","questions":[{"title":"Where?","options":["a","b"]},{"title":"When?"}]}`
	feed(s, "item/started", item)
	feed(s, "item/completed", item)
	q := next(t, s, core.EvRequest).Request
	if !q.Async || q.Kind != core.RequestQuestion || len(q.Questions) != 2 || len(q.Questions[0].Options) != 2 || q.Questions[1].ID != `["request_user_input_async","call1",1]` {
		t.Fatal(q)
	}
	feed(s, "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	if e := next(t, s, core.EvTurnCompleted); e.Text != "" || len(s.requests) != 0 {
		t.Fatal(e)
	}
	in := core.Input{Origin: core.OriginUser, Answers: []core.Answer{{ID: q.Questions[0].ID, Question: "Where?", Answer: "a"}}}
	got := structuredInput(in)[0]["text"].(string)
	if !strings.Contains(got, `"questionItemId":"[\"request_user_input_async\",\"call1\",0]"`) || !strings.HasPrefix(got, "<send_user_message_question_reply>") {
		t.Fatal(got)
	}
}

func TestSyncQuestionAnswerAuthority(t *testing.T) {
	r := request{method: userInput}
	if err := json.Unmarshal([]byte(`{"questions":[{"id":"fruit","question":"Which?"}]}`), &r); err != nil {
		t.Fatal(err)
	}
	a := core.Resolution{Answers: map[string]string{"fruit": "Pear"}}
	got := func() string {
		return r.reply(a)["answers"].(object)["fruit"].(object)["answers"].([]string)[0]
	}
	if got() != "Pear" {
		t.Fatal(got())
	}
	a.By = "thr_planner"
	a.Attribution = "Answered by your parent agent, Claude Code (thr_planner)."
	if !strings.Contains(got(), "thr_planner") || a.Answers["fruit"] != "Pear" {
		t.Fatal(got())
	}
}

func TestAsyncQuestionQuotesOnlyModelFields(t *testing.T) {
	user := "use $my-skill on @this\nor give me an alternative"
	input := asyncReply([]core.Answer{{ID: "id-$generated", Question: "@file $skill\r" + strings.Repeat("界", 300), Answer: user}})
	if strings.Contains(input, "@file") || strings.Contains(input, "$skill") || strings.Contains(input, "$generated") || !strings.Contains(input, "$my-skill on @this") {
		t.Fatal(input)
	}
	var batch []core.Answer
	if err := json.Unmarshal([]byte(strings.Split(input, "\n")[1]), &batch); err != nil {
		t.Fatal(err)
	}
	a := batch[0]
	if a.ID != "id-$generated" || a.Answer != user || len(a.Question) > 512 || !strings.HasPrefix(a.Question, "@file $skill ") || strings.Contains(a.Question, "�") {
		t.Fatal(a)
	}
}

func TestFullAccessApprovalScope(t *testing.T) {
	for _, tc := range []struct {
		name, method, fields string
		accept               bool
	}{
		{"command", commandApproval, `"command":"echo hello"`, true},
		{"network null", commandApproval, `"networkApprovalContext":null,"proposedNetworkPolicyAmendments":[]`, true},
		{"single file edit", fileApproval, `"grantRoot":null`, true},
		{"file session grant", fileApproval, `"grantRoot":"workspace"`, false},
		{"command choices", commandApproval, `"availableDecisions":[{"acceptWithExecpolicyAmendment":{}},"accept","decline"]`, true},
		{"no single command option", commandApproval, `"availableDecisions":["acceptForSession","cancel"]`, false},
		{"managed network", commandApproval, `"networkApprovalContext":{"host":"example.org"}`, false},
		{"network policy", commandApproval, `"proposedNetworkPolicyAmendments":[{}]`, false},
		{"user", userInput, `"questions":[]`, false},
		{"permissions", permissions, `"permissions":{}`, false},
		{"MCP", elicitation, `"message":"Sign in"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testSession()
			feed(s, "turn/started", `"turn":{"id":"t"}`)
			next(t, s, core.EvTurnStarted)
			var result object
			s.instance.proc = &process{writeJSON: func(msg any) error {
				result = msg.(object)["result"].(object)
				return nil
			}}
			for _, mode := range []core.Permission{core.PermissionFull, core.PermissionAsk, ""} {
				s.spec.Settings.Permission = mode
				s.effective.Permission = mode
				if mode == "" {
					s.effective.Permission = core.PermissionFull
				}
				result = nil
				s.instance.handleRequest(packet{ID: json.RawMessage("4"), Method: tc.method, Params: json.RawMessage(`{"threadId":"s","turnId":"t",` + tc.fields + "}")})
				if tc.accept && mode == core.PermissionFull {
					if result["decision"] != "accept" || len(s.requests) != 0 || len(s.events) != 0 {
						t.Fatal(result, s.requests)
					}
				} else {
					if result != nil {
						t.Fatal("unexpected auto approval", mode, result)
					}
					next(t, s, core.EvRequest)
					delete(s.requests, "4")
				}
			}
		})
	}
}

func TestFullAccessIsScopedToTheSelectedSessionAndTurn(t *testing.T) {
	s := testSession()
	s.spec.Settings.Permission = core.PermissionFull
	s.effective.Permission = core.PermissionFull
	feed(s, "turn/started", `"turn":{"id":"current"}`)
	next(t, s, core.EvTurnStarted)
	for _, r := range []*request{
		{method: commandApproval, ThreadID: "s"},
		{method: commandApproval, ThreadID: "s", TurnID: "previous"},
		{method: commandApproval, ThreadID: "other", TurnID: "current"},
		{method: fileApproval, ThreadID: "s", TurnID: "previous"},
	} {
		if s.autoApprove(r) {
			t.Fatalf("approved outside the current turn: %+v", r)
		}
	}
	s.effective.Permission = core.PermissionAsk
	if s.autoApprove(&request{method: commandApproval, ThreadID: "s", TurnID: "current"}) {
		t.Fatal("ignored the active policy")
	}
}

func TestNativeSettingsCannotAuthorizeFullAccess(t *testing.T) {
	s := testSession()
	s.spec.Settings.Permission = core.PermissionAsk
	s.effective.Permission = core.PermissionAsk
	feed(s, "turn/started", `"turn":{"id":"current"}`)
	next(t, s, core.EvTurnStarted)
	s.updateSettings(core.Settings{Permission: core.PermissionFull})
	if s.spec.Settings.Permission != core.PermissionAsk || s.autoApprove(&request{method: commandApproval, ThreadID: "s", TurnID: "current"}) {
		t.Fatal("native permission report authorized an approval")
	}
	params := object{}
	actual, err := s.overrides(t.Context(), params, s.spec.Settings, false)
	if err != nil || params["permissions"] != ":read-only" || actual.Permission != core.PermissionAsk {
		t.Fatal("explicit permission was not restored", params, actual, err)
	}
}

func TestNativeAgentLateMetadataAndInputs(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"root"}`)
	next(t, s, core.EvTurnStarted)
	feedThread(s, "child", "turn/started", `"turn":{"id":"one","rootTurnId":"root"}`)
	next(t, s, core.EvTurnStarted)
	feed(s, "item/completed", `"item":{"id":"spawn","type":"collabAgentToolCall","tool":"spawnAgent","receiverThreadIds":["child"],"prompt":"audit","model":"reader","reasoningEffort":"high"}`)
	if e := next(t, s, core.EvInput); e.Text != "audit" || e.Agent.Model != "reader" || e.Agent.Effort != "high" {
		t.Fatal(e)
	}
	next(t, s, core.EvToolCompleted)
	feedThread(s, "child", "item/completed", `"item":{"type":"userMessage","content":[{"type":"text","text":"audit"}]}`)
	feedThread(s, "child", "item/completed", `"item":{"type":"userMessage","content":[{"type":"text","text":"one"},{"type":"text","text":"more"}]}`)
	if e := next(t, s, core.EvInput); e.Text != "one\nmore" {
		t.Fatal(e)
	}
	feedThread(s, "child", "turn/completed", `"turn":{"id":"one","status":"completed"}`)
	next(t, s, core.EvTurnCompleted)
	feed(s, "item/started", `"item":{"type":"subAgentActivity","kind":"started","agentPath":"/root/worker","agentThreadId":"child"}`)
	if e := next(t, s, core.EvAgentInfo); e.Agent.Name != "worker" || e.Agent.Model != "reader" || s.Busy() {
		t.Fatal(e)
	}
}

func TestSpawnPromptFromMatchingCall(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollout.jsonl")
	data := `{"type":"response_item","payload":{"type":"function_call","name":"spawn_agent","arguments":"{\"message\":\"the actual task\"}","call_id":"yes"}}` + "\n" +
		`{"type":"response_item","payload":{"type":"function_call","name":"spawn_agent","arguments":"{\"message\":\"unrelated\"}","call_id":"no"}}` + "\n" +
		strings.Repeat("x", 128<<10)
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	if got := agentPrompt(path, "yes", true); got != "the actual task" {
		t.Fatal(got)
	}
	if got := agentPrompt(path, "absent", true); got != "" {
		t.Fatal(got)
	}
}

func TestChildAsyncQuestionBelongsToOwner(t *testing.T) {
	s := testSession()
	s.children["worker"] = childTurn{active: true, id: "one", agent: core.Agent{ID: "worker", Name: "alice"}}
	feedThread(s, "worker", "item/completed", `"item":{"type":"agentMessage","delivery":"async","id":"q1","questions":[{"title":"Ship?","options":["Yes","No"]}]}`)
	q := next(t, s, core.EvRequest)
	if q.Agent != nil || q.Request.Agent != "alice" || !q.Request.Async || q.Request.Questions[0].Options[1].Label != "No" {
		t.Fatal(q)
	}
	if e := next(t, s, core.EvMessage); e.Agent.ID != "worker" || e.Text != "Ship?" {
		t.Fatal(e)
	}
}

func TestVeryLongApprovalPreview(t *testing.T) {
	command := "printf " + strings.Repeat("界<&", 180000) + "   "
	raw, _ := json.Marshal(command)
	q := (&request{method: commandApproval, Command: raw, Cwd: "/workspace", Reason: "Run checks"}).prompt()
	if len(q.Title) > 256 || !utf8.ValidString(q.Title) || !strings.Contains(q.Title, "printf") || !strings.HasSuffix(q.Detail, command) {
		t.Fatalf("command title=%d bytes, detail=%d bytes", len(q.Title), len(q.Detail))
	}
	message := strings.Repeat("Note　", 200000) + "end"
	q = (&request{method: elicitation, Message: message, ServerName: "demo", URL: "https://example.org"}).prompt()
	if len(q.Title) > 256 || !utf8.ValidString(q.Title) || !strings.Contains(q.Detail, message) || !strings.Contains(q.Detail, "https://example.org") {
		t.Fatalf("elicitation title=%d bytes, detail=%d bytes", len(q.Title), len(q.Detail))
	}
}

func TestNativeFollowupsBeforeAndDuringTurn(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"root"}`)
	next(t, s, core.EvTurnStarted)
	s.children["agent"] = childTurn{id: "previous", agent: core.Agent{ID: "agent"}, hasTask: true}
	send := func(id string) {
		feed(s, "item/completed", fmt.Sprintf(`"item":{"type":"collabAgentToolCall","tool":"sendInput","id":%q,"receiverThreadIds":["agent"],"prompt":"same"}`, id))
		next(t, s, core.EvToolCompleted)
	}
	send("one")
	send("two")
	if s.Busy() || len(s.events) != 0 {
		t.Fatal("an idle agent received a message in the previous turn")
	}
	feedThread(s, "agent", "turn/started", `"turn":{"id":"current"}`)
	next(t, s, core.EvTurnStarted)
	for range 2 {
		if e := next(t, s, core.EvInput); e.TurnID != "current" || e.Text != "same" || e.AgentFrom != "s" {
			t.Fatal(e)
		}
	}
	for range 2 {
		feedThread(s, "agent", "item/completed", `"item":{"type":"userMessage","content":[{"type":"text","text":"same"}]}`)
	}
	if len(s.events) != 0 {
		t.Fatal("repeated userMessage echo")
	}
	feedThread(s, "agent", "item/completed", `"item":{"type":"userMessage","content":[{"type":"text","text":"same"}]}`)
	if e := next(t, s, core.EvInput); e.AgentFrom != "" || e.Text != "same" {
		t.Fatal(e)
	}
	feed(s, "item/completed", `"item":{"type":"collabAgentToolCall","id":"three","tool":"sendInput","receiverThreadIds":["agent"],"prompt":"extra"}`)
	if e := next(t, s, core.EvInput); e.AgentFrom != "s" || e.TurnID != "current" || e.Text != "extra" {
		t.Fatal(e)
	}
	next(t, s, core.EvToolCompleted)
}

// Item notifications from different native threads can interleave. The
// receiver can even finish its turn before sendInput completes on the sender.
func TestNativeSendInputReceiverFirst(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"root"}`)
	next(t, s, core.EvTurnStarted)
	s.children["parent"] = childTurn{agent: core.Agent{ID: "parent"}, id: "p", active: true}
	s.children["worker"] = childTurn{agent: core.Agent{ID: "worker"}, id: "previous", hasTask: true}
	sending := `"item":{"type":"collabAgentToolCall","id":"followup","tool":"sendInput","receiverThreadIds":["worker"],"prompt":"check"}`
	feedThread(s, "parent", "item/started", sending)
	next(t, s, core.EvToolStarted)
	feedThread(s, "worker", "turn/started", `"turn":{"id":"t"}`)
	next(t, s, core.EvTurnStarted)
	feedThread(s, "worker", "item/completed", `"item":{"type":"userMessage","content":[{"type":"text","text":"check"}]}`)
	if e := next(t, s, core.EvInput); e.AgentFrom != "parent" || e.Agent.ID != "worker" || e.Text != "check" {
		t.Errorf("lost the actual sender: %+v", e)
	}
	feedThread(s, "worker", "turn/completed", `"turn":{"id":"t","status":"completed"}`)
	next(t, s, core.EvTurnCompleted)
	feedThread(s, "parent", "item/completed", sending)
	next(t, s, core.EvToolCompleted)
	feedThread(s, "worker", "turn/started", `"turn":{"id":"later-turn"}`)
	next(t, s, core.EvTurnStarted)
	if len(s.events) != 0 {
		t.Fatal("late sender notification repeated an input on the next turn", <-s.events)
	}
}

func TestNativeSendInputConcurrentCalls(t *testing.T) {
	var child childTurn
	first := item{ID: "a", Prompt: "same"}
	second := item{ID: "b", Prompt: first.Prompt}
	if child.forward("parent", first, false) || child.forward("sibling", second, false) {
		t.Fatal("forwarded an unfinished sendInput")
	}
	if sender, emit := child.receive("same"); !emit || sender != "parent" {
		t.Fatal("wrong first sender", sender)
	}
	if !child.forward("sibling", second, true) || child.forward("parent", first, true) {
		t.Fatal("out-of-order receipts did not match their calls")
	}
	if len(child.sending) != 0 {
		t.Fatal("stale sendInput calls", child.sending)
	}
}

func TestOnlyPublicSummaryAndModelFootprint(t *testing.T) {
	s := testSession()
	feed(s, "item/reasoning/textDelta", `"itemId":"r","delta":"private"`)
	feed(s, "item/reasoning/summaryTextDelta", `"itemId":"none","delta":"  \n"`)
	feed(s, "item/completed", `"item":{"id":"none","type":"reasoning","summary":["","\n"],"content":["private"]}`)

	feed(s, "item/reasoning/summaryTextDelta", `"itemId":"r","summaryIndex":0,"delta":"分"`)
	feed(s, "item/reasoning/summaryTextDelta", `"itemId":"r","summaryIndex":1,"delta":"步"`)
	feed(s, "item/completed", `"item":{"id":"r","type":"reasoning","summary":["分","步"],"content":["private"]}`)
	a, b, c := next(t, s, core.EvReasoningDelta), next(t, s, core.EvReasoningDelta), next(t, s, core.EvReasoning)
	if a.Text != "分" || b.Offset != 3 || b.Text != "\n\n步" || c.Text != a.Text+b.Text || len(s.summaries) != 0 {
		t.Fatal(a, b, c)
	}
	feed(s, "thread/tokenUsage/updated", `"tokenUsage":{"modelContextWindow":1000,"total":{"totalTokens":45000},"last":{"inputTokens":100,"cachedInputTokens":80,"outputTokens":32,"reasoningOutputTokens":21,"totalTokens":132}}`)
	u := next(t, s, core.EvUsage).Usage
	if u.ContextTokens != 132 || u.Last.Input != 100 || u.Last.Cached != 80 || u.Last.CacheWrite != nil || *u.Last.Reasoning != 21 {
		t.Fatal(u)
	}
}

func TestPatchKindsAndCommandPreview(t *testing.T) {
	s := testSession()
	feed(s, "item/completed", `"item":{"id":"p","type":"fileChange","status":"completed","changes":[{"kind":{"type":"add"},"path":"a","diff":"first\nsecond\n"},{"kind":{"type":"update","move_path":"b"},"path":"a","diff":"@@ -1 +1 @@\n-first\n+updated\n"},{"kind":{"type":"delete"},"path":"c","diff":"line"}]}`)
	c := next(t, s, core.EvToolCompleted).Tool.Changes
	if len(c) != 3 || c[0].Added != 2 || !strings.Contains(c[0].Diff, "+second") || c[1].MoveTo != "b" || c[1].Added != 1 || c[1].Removed != 1 || c[2].Removed != 1 {
		t.Fatal(c)
	}
	out := "error: " + strings.Repeat("界", 18000) + "done"
	tool := item{Type: "commandExecution", Command: strings.Repeat("界", 7000), AggregatedOutput: out}.toolCall(true)
	if !tool.CommandTruncated || !utf8.ValidString(tool.Command) || !strings.HasSuffix(tool.Command, "…") {
		t.Fatal("partial command was not marked or split unicode")
	}
	short := item{Type: "commandExecution", Command: "echo …"}.toolCall(true)
	if short.CommandTruncated {
		t.Fatal("a literal ellipsis is not a truncation marker")
	}
	if !strings.HasPrefix(tool.Output, "error: ") || !strings.HasSuffix(tool.OutputTail, "done") || tool.Omitted+len(tool.Output)+len(tool.OutputTail) != len(out) || tool.Omitted == 0 || !utf8.ValidString(tool.Output+tool.OutputTail) {
		t.Fatal("lost either end or split unicode")
	}
}

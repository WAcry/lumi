package claude

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/terminal"
	"github.com/WAcry/lumi/internal/core"
)

func testSession() *session {
	return &session{
		events: make(chan core.Event, 32), commands: make(chan *call), done: make(chan struct{}),
		calls: make(map[string]*call), requests: make(map[string]*request),
	}
}

func TestCommand(t *testing.T) {
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	spec := core.SessionSpec{
		Instance: core.Instance{Binary: bin, ConfigDir: "C config", Args: []string{"--verbose"}},
		Env:      []string{"KEEP=one", "CLAUDE_CONFIG_DIR=old"}, StateDir: t.TempDir(),
		MCPURL: "http://127.0.0.1:8888/test",
	}
	cmd, err := command(spec, "id", "my mod", "http://test/")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{bin, "--session-id", "id", "--plugin-dir", "my mod", "--settings", filepath.Join(spec.StateDir, "claude-settings.json"), "--mcp-config", filepath.Join(spec.StateDir, "claude-mcp.json"), "--allowedTools", "mcp__lumi", "--disallowedTools", "Agent", "Workflow", "--verbose"}
	if !slices.Equal(cmd.Args, want) {
		t.Fatalf("args %q", cmd.Args)
	}
	if !slices.Equal(cmd.Env, []string{"KEEP=one", "CLAUDE_CONFIG_DIR=old", "LUMI_BRIDGE=http://test/", "LUMI_STEP_SETTINGS={}", "CLAUDE_CODE_DISABLE_AGENT_VIEW=1", "CLAUDE_CONFIG_DIR=C config"}) {
		t.Fatalf("env %q", cmd.Env)
	}
	data, err := os.ReadFile(cmd.Args[8])
	if err != nil || !strings.Contains(string(data), spec.MCPURL) {
		t.Fatalf("mcp file: %s %v", data, err)
	}
	spec.Instance.KeepNativeSubagents = true
	spec.NativeID = "id"
	spec.Instructions = "instructions"
	spec.Settings.Model = "haiku"
	spec.Settings.Effort = "low"
	cmd, err = command(spec, "id", "my mod", "http://test/")
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Args[1] != "--resume" || !slices.Equal(cmd.Args[11:], []string{"--append-system-prompt", "instructions", "--verbose"}) ||
		!slices.Contains(cmd.Env, `LUMI_STEP_SETTINGS={"model":"haiku","effort":"low"}`) {
		t.Fatal(cmd.Args)
	}
}

func TestEvents(t *testing.T) {
	s := testSession()
	s.handle(modEvent{Kind: "input", Source: "composer", Text: "Hello"})
	s.handle(modEvent{Kind: "start", Turn: "one"})
	if e := <-s.events; e.Kind != core.EvInput || e.Origin != core.OriginUser || len(e.Markers) != 0 {
		t.Fatal(e)
	}
	if e := <-s.events; e.Kind != core.EvTurnStarted || e.Origin != core.OriginUser {
		t.Fatal(e)
	}
	if err := s.Submit(t.Context(), core.Input{Text: "busy"}); !errors.Is(err, core.ErrBusy) {
		t.Fatal(err)
	}
	for i, part := range []string{"中", "🙂"} {
		s.handle(modEvent{Kind: "delta", Item: "a", Turn: "one", Text: part})
		if e := <-s.events; e.Kind != core.EvTextDelta || e.Offset != i*3 || e.Text != part {
			t.Fatal(e)
		}
	}
	s.handle(modEvent{Kind: "message", Item: "a", Turn: "one", Text: "中🙂"})
	s.handle(modEvent{Kind: "delta", Item: "b", Turn: "one", Text: "B"})
	if e := <-s.events; e.Kind != core.EvMessage || e.ItemID != "a" {
		t.Fatal(e)
	}
	if e := <-s.events; e.Offset != 0 || e.ItemID != "b" {
		t.Fatal(e)
	}
	s.handle(modEvent{Kind: "complete", Turn: "one", Reason: "answer", Text: "B"})
	if e := <-s.events; e.Kind != core.EvTurnCompleted || e.Text != "B" || e.Outcome != core.OutcomeDone {
		t.Fatal(e)
	}
	s.handle(modEvent{Kind: "start", Turn: "two"})
	if e := <-s.events; e.Origin != core.OriginSelf {
		t.Fatal(e)
	}
}

func TestUsage(t *testing.T) {
	s := testSession()
	r := httptest.NewRequest("POST", "/event", strings.NewReader(`{"kind":"usage","context":{"tokens":10,"window":100},"expires":1800000000000,"rateLimits":[{"kind":"seven_day","percentUsed":1.2,"resetsAt":"2026-12-30T01:00:00Z"}]}`))
	s.event(httptest.NewRecorder(), r)
	u := (<-s.events).Usage
	if u.ContextWindow != 100 || u.ContextTokens != 10 || u.CacheExpiresAt.UnixMilli() != 1800000000000 || u.Limits[0].Name != "7d" || u.Limits[0].UsedPct != 1.2 || u.Limits[0].ResetsAt.Hour() != 1 {
		t.Fatal(u)
	}
}

func TestBackgroundWork(t *testing.T) {
	s := testSession()
	for _, tc := range []struct {
		body string
		busy bool
	}{
		{`{"hook_event_name":"Stop","session_crons":[{"id":"wakeup"}]}`, true},
		{`{"hook_event_name":"Stop","agent_id":"child","background_tasks":[]}`, true},
		{`{"hook_event_name":"Stop","session_crons":[]}`, false},
		{`{"hook_event_name":"Stop","background_tasks":[{"type":"monitor"},{"type":"subagent"}]}`, true},
		{`{"hook_event_name":"Stop","background_tasks":[]}`, false},
	} {
		s.hook(httptest.NewRecorder(), httptest.NewRequest("POST", "/hook", strings.NewReader(tc.body)))
		if s.Busy() != tc.busy {
			t.Fatal(tc.body)
		}
	}
	s.handle(modEvent{Kind: "toolEnd", Tool: "Bash", Background: true})
	s.handle(modEvent{Kind: "complete", Reason: "aborted"})
	if !s.Busy() {
		t.Fatal("lost a successful launch when Stop was skipped")
	}
}

func TestHookOutcomes(t *testing.T) {
	for _, test := range []struct {
		hook    string
		outcome core.Outcome
		message string
	}{
		{`{"hook_event_name":"StopFailure","error_details":"backend failed"}`, core.OutcomeFailed, "backend failed"},
		{`{"hook_event_name":"Interrupt","source":"user"}`, core.OutcomeInterrupted, ""},
	} {
		s := testSession()
		s.turn = "a"
		s.hook(httptest.NewRecorder(), httptest.NewRequest("POST", "/hook", strings.NewReader(test.hook)))
		s.handle(modEvent{Kind: "complete", Turn: "a"})
		if e := <-s.events; e.Outcome != test.outcome || e.Error != test.message {
			t.Fatal(e)
		}
	}
}

func TestResolvedDecision(t *testing.T) {
	s := testSession()
	s.ask(core.Request{ID: "a", Kind: core.RequestPermission})
	<-s.events
	if err := s.Resolve(t.Context(), "a", core.Resolution{Allow: true}); err != nil {
		t.Fatal(err)
	}
	if e := <-s.events; e.Kind != core.EvRequestResolved || e.Resolution == nil || !e.Resolution.Allow {
		t.Fatal(e)
	}
}

func TestRequestWithdrawn(t *testing.T) {
	s := testSession()
	ctx, cancel := context.WithCancel(t.Context())
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		s.approve(ctx, hookInput{Event: "PermissionRequest", Tool: "Bash", Input: json.RawMessage(`{"command":"test"}`)})
	}()
	req := (<-s.events).Request
	cancel()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("request still blocked")
	}
	if e := <-s.events; e.Kind != core.EvRequestResolved || e.Request.ID != req.ID || e.Resolution != nil {
		t.Fatal(e)
	}
	if err := s.Resolve(t.Context(), req.ID, core.Resolution{Allow: true}); err == nil {
		t.Fatal("accepted late answer")
	}
}

func TestTrustPromptChanged(t *testing.T) {
	s := testSession()
	pty := &testPTY{}
	s.term = terminal.New(pty)
	defer s.term.Close()
	s.ask(core.Request{ID: "folder", Kind: core.RequestTrust})
	s.term.Feed([]byte("WARNING: Claude Code running in Bypass Permissions mode\r\n> No, exit\r\n  Yes, I accept\r\nenter to confirm"))
	if err := s.Resolve(t.Context(), "folder", core.Resolution{Allow: true}); err == nil || pty.Len() != 0 {
		t.Fatalf("stale trust answer: %v, wrote %q", err, pty.String())
	}
	<-s.events
	s.clearTrust()
	if e := <-s.events; e.Kind != core.EvRequestResolved || e.Resolution != nil {
		t.Fatal("recorded a rejected decision", e)
	}
}

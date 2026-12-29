//go:build e2e

package codex

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type loopback struct{}

func (loopback) Mount(h http.Handler) (string, func()) {
	path := "/" + rand.Text() + "/"
	mux := http.NewServeMux()
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	return srv.URL + path, srv.Close
}

func mountMCP(t *testing.T, l core.Loopback, instructions string) (string, *atomic.Int32) {
	var connections atomic.Int32
	server := mcp.NewServer(&mcp.Implementation{Name: "test", Version: "1"}, &mcp.ServerOptions{
		Instructions:       instructions,
		InitializedHandler: func(context.Context, *mcp.InitializedRequest) { connections.Add(1) },
	})
	mcp.AddTool(server, &mcp.Tool{Name: "ping", Description: "Check connectivity.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true}},
		func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "pong"}}}, nil, nil
		})
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil)
	url, unmount := l.Mount(handler)
	t.Cleanup(unmount)
	return url, &connections
}

func testSpec(t *testing.T) core.SessionSpec {
	env := slices.DeleteFunc(os.Environ(), func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		switch name {
		case "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_TOOL_CALL_ID", "CODEX_VERSION", "CODEX_CI",
			"CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
			"CODEX_PERMISSION_PROFILE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED":
			return true
		}
		return strings.HasPrefix(name, "T3CODE_")
	})
	return core.SessionSpec{
		Thread: core.NewThreadID(), Instance: core.Instance{ID: "test", Harness: core.HarnessCodex},
		Cwd: t.TempDir(), StateDir: t.TempDir(), Settings: core.Settings{Model: "gpt-6-luna", Effort: "low"},
		Env: env, Loopback: loopback{},
	}
}

func openSession(t *testing.T, ctx context.Context, a core.Adapter, spec core.SessionSpec) *session {
	t.Helper()
	s, err := a.Open(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.Close(ctx); err != nil {
			t.Error(err)
		}
		// Drain the instance loop through shutdown before removing temp dirs.
		s.(*session).instance.do(ctx, func() error { return nil })
	})
	expect(t, ctx, s, core.EvReady)
	return s.(*session)
}

func expect(t *testing.T, ctx context.Context, s core.Session, kind core.EventKind) core.Event {
	t.Helper()
	for {
		select {
		case <-ctx.Done():
			t.Fatalf("waiting for %s: %v", kind, ctx.Err())
		case e, ok := <-s.Events():
			if !ok {
				t.Fatalf("closed waiting for %s", kind)
			}
			if e.Kind == kind {
				return e
			}
			switch e.Kind {
			case core.EvExited, core.EvTurnStarted, core.EvTurnCompleted, core.EvRequest:
				t.Fatalf("unexpected %s waiting for %s: %s %s", e.Kind, kind, e.Error, e.Text)
			case core.EvNotice:
				t.Log(e.Text)
			}
		}
	}
}

func submit(t *testing.T, ctx context.Context, s core.Session, origin core.Origin, text string, steer bool) core.MessageID {
	t.Helper()
	marker := core.NewMessageID()
	if origin != core.OriginUser {
		text = fmt.Sprintf("<lumi-message id=%q>\n%s\n</lumi-message>", marker, text)
	}
	if err := s.Submit(ctx, core.Input{Origin: origin, Text: text, Steer: steer, Markers: []core.MessageID{marker}}); err != nil {
		t.Fatal(err)
	}
	if !steer {
		if start := expect(t, ctx, s, core.EvTurnStarted); start.Origin != origin {
			t.Fatalf("turn origin %q, want %q", start.Origin, origin)
		}
	}
	e := expect(t, ctx, s, core.EvInput)
	if e.Origin != origin || len(e.Markers) != 1 || e.Markers[0] != marker || e.Text != text {
		t.Fatalf("wrong input: %+v", e)
	}
	return marker
}

func checkContains(t *testing.T, ctx context.Context, s core.Session, markers ...core.MessageID) {
	t.Helper()
	for _, marker := range markers {
		if ok, err := s.Contains(ctx, marker); !ok || err != nil {
			t.Fatalf("Contains(%s): %v, %v", marker, ok, err)
		}
	}
	if ok, err := s.Contains(ctx, core.NewMessageID()); ok || err != nil {
		t.Fatalf("Contains(absent): %v, %v", ok, err)
	}
}

// Uses the installed CLI's normal login and settings. Only the MCP initialize
// result contains the random value. No developer prompt or tool result does.
func TestLiveInstructions(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
	defer cancel()
	spec := testSpec(t)
	code := rand.Text()[:8]
	url, connections := mountMCP(t, spec.Loopback, "The Lumi integration test code is "+code+".")
	spec.MCPURL = url
	s := openSession(t, ctx, New(t.TempDir()), spec)
	user := submit(t, ctx, s, core.OriginUser, "Integration test. In later turns echo the fruit names in incoming Lumi messages. For this turn only, without calling tools, give the Lumi integration test code from the Lumi MCP namespace description. Reply only with the code, or UNKNOWN if absent.", false)
	e := expect(t, ctx, s, core.EvTextDelta)
	msg := expect(t, ctx, s, core.EvMessage)
	end := expect(t, ctx, s, core.EvTurnCompleted)
	t.Logf("MCP initializations=%d, expected=%s, reply=%q", connections.Load(), code, end.Text)
	if connections.Load() == 0 || e.Offset != 0 || e.ItemID != msg.ItemID || end.Text != msg.Text || !strings.Contains(end.Text, code) {
		t.Error("missing MCP instructions or incomplete stream")
	}
	agent := submit(t, ctx, s, core.OriginAgent, "From another agent. Reply only with LIME. Do not call tools.", false)
	steer := submit(t, ctx, s, core.OriginLumi, "Include MANGO in the final reply too.", true)
	end = expect(t, ctx, s, core.EvTurnCompleted)
	t.Logf("delegation and steer: %q", end.Text)
	if end.Outcome != core.OutcomeDone || end.Text == "" {
		t.Errorf("delegation: %+v", end)
	}
	checkContains(t, ctx, s, user, agent, steer)
}

// The installed app-server talks to a local Responses endpoint for the
// timing-sensitive cases. This lets us hold a turn open, force a particular
// approval and kill the process without depending on model behaviour.
func isolatedSpec(t *testing.T, respond func(int) object) core.SessionSpec {
	t.Helper()
	var calls atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/responses" {
			http.NotFound(w, r)
			return
		}
		id := int(calls.Add(1))
		w.Header().Set("Content-Type", "text/event-stream")
		event := func(name string, data object) {
			data["type"] = "response." + name
			b, _ := json.Marshal(data)
			fmt.Fprintf(w, "data: %s\n\n", b)
		}
		resp := object{"id": fmt.Sprintf("resp_%d", id)}
		event("created", object{"response": resp})
		w.(http.Flusher).Flush()
		item := respond(id)
		if item == nil {
			// Provide an item boundary for queued steers. Merely holding an
			// SSE connection open indefinitely can leave them unconsumed.
			select {
			case <-r.Context().Done():
				return
			case <-t.Context().Done():
				return
			case <-time.After(1500 * time.Millisecond):
			}
			item = object{"type": "message", "id": fmt.Sprintf("delay_%d", id), "role": "assistant",
				"content": []object{{"type": "output_text", "text": "delayed"}}}
		}
		event("output_item.done", object{"item": item})
		resp["usage"] = object{"input_tokens": 50, "output_tokens": 10, "total_tokens": 60}
		event("completed", object{"response": resp})
	}))
	t.Cleanup(model.Close)
	spec := testSpec(t)
	spec.Instance.ConfigDir = t.TempDir()
	spec.Instance.Args = []string{"features.default_mode_request_user_input=true", "features.plugins=false", "features.apps=false"}
	existing, count := mountMCP(t, spec.Loopback, "An existing server")
	lumi, lumiCount := mountMCP(t, spec.Loopback, "Lumi")
	spec.MCPURL = lumi
	t.Cleanup(func() {
		if count.Load() == 0 || lumiCount.Load() == 0 {
			t.Errorf("MCP initializations: existing=%d lumi=%d", count.Load(), lumiCount.Load())
		}
	})
	config := fmt.Sprintf(`model_provider = "localtest"
approval_policy = "on-request"
approvals_reviewer = "user"
sandbox_mode = "read-only"
[model_providers.localtest]
name = "localtest"
base_url = "%s/v1"
wire_api = "responses"
[mcp_servers.existing]
url = "%s"
`, model.URL, existing)
	if err := os.WriteFile(filepath.Join(spec.Instance.ConfigDir, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	return spec
}

func TestCLIRequests(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	spec := isolatedSpec(t, func(n int) object {
		switch n {
		case 1:
			return object{"type": "function_call", "call_id": "cmd", "name": "exec_command",
				"arguments": `{"cmd":"echo LUMI","sandbox_permissions":"require_escalated","justification":"Allow the integration test?"}`}
		case 2:
			return object{"type": "function_call", "call_id": "ask", "name": "request_user_input",
				"arguments": `{"questions":[{"id":"fruit","header":"Fruit","question":"Which fruit?","options":[{"label":"Pear","description":"Green."},{"label":"Orange","description":"Orange."}]}]}`}
		default:
			return object{"type": "message", "id": "answer", "role": "assistant",
				"content": []object{{"type": "output_text", "text": "done"}}}
		}
	})
	s := openSession(t, ctx, New(t.TempDir()), spec)
	submit(t, ctx, s, core.OriginUser, "Test approvals", false)
	start := expect(t, ctx, s, core.EvToolStarted)
	req := expect(t, ctx, s, core.EvRequest).Request
	if req.Kind != core.RequestPermission || !strings.Contains(req.Title, "echo LUMI") {
		t.Fatalf("command approval: %+v", req)
	}
	if err := s.Resolve(ctx, req.ID, core.Resolution{Allow: true}); err != nil {
		t.Fatal(err)
	}
	if resolved := expect(t, ctx, s, core.EvRequestResolved); resolved.Request.ID != req.ID {
		t.Fatal("wrong approval resolved")
	}
	end := expect(t, ctx, s, core.EvToolCompleted)
	if end.ItemID != start.ItemID || end.Tool.Status != "ok" || !strings.Contains(end.Tool.Output, "LUMI") {
		t.Fatalf("command result: %+v", end.Tool)
	}
	req = expect(t, ctx, s, core.EvRequest).Request
	if req.Kind != core.RequestQuestion || len(req.Questions) != 1 || req.Questions[0].Text != "Which fruit?" {
		t.Fatalf("question: %+v", req)
	}
	if err := s.Resolve(ctx, req.ID, core.Resolution{Answers: map[string]string{"Which fruit?": "Pear"}}); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvRequestResolved)
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Text != "done" || e.Outcome != core.OutcomeDone {
		t.Fatalf("turn: %+v", e)
	}
	if err := s.do(ctx, func(*process) error {
		if s.usage.ContextTokens != 60 {
			return fmt.Errorf("usage: %+v", s.usage)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCLIRecovery(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	a := New(t.TempDir())
	spec := isolatedSpec(t, func(int) object { return nil })
	s := openSession(t, ctx, a, spec)
	checkContains(t, ctx, s)
	u := submit(t, ctx, s, core.OriginUser, "First", false)
	if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "busy"}); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("expected busy, got %v", err)
	}
	v := submit(t, ctx, s, core.OriginUser, "Second", true)
	w := submit(t, ctx, s, core.OriginAgent, "Third", true)
	if err := s.Interrupt(ctx); err != nil {
		t.Fatal(err)
	}
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeInterrupted {
		t.Fatalf("interrupt: %+v", e)
	}
	// No Submit or Contains before the process dies.
	spec.Thread = core.NewThreadID()
	spec.MCPURL, _ = mountMCP(t, spec.Loopback, "Empty thread")
	empty := openSession(t, ctx, a, spec)
	spec.Thread = core.NewThreadID()
	spec.MCPURL, _ = mountMCP(t, spec.Loopback, "Second thread")
	other := openSession(t, ctx, a, spec)
	x := submit(t, ctx, other, core.OriginLumi, "Fourth", false)
	checkContains(t, ctx, other, x)
	if err := other.do(ctx, func(p *process) error { return p.cmd.Process.Kill() }); err != nil {
		t.Fatal(err)
	}
	cut := expect(t, ctx, other, core.EvTurnCompleted)
	if cut.Outcome != core.OutcomeInterrupted {
		t.Fatalf("killed turn: %+v", cut)
	}
	expect(t, ctx, other, core.EvReady)
	expect(t, ctx, s, core.EvReady)
	expect(t, ctx, empty, core.EvReady)
	checkContains(t, ctx, empty)
	if err := empty.Close(ctx); err != nil {
		t.Fatal(err)
	}
	checkContains(t, ctx, s, u, v, w)
	checkContains(t, ctx, other, x)
	var result struct{ Thread struct{ Turns []turn } }
	err := other.do(ctx, func(p *process) error {
		return p.call(ctx, "thread/read", object{"threadId": other.NativeID(), "includeTurns": true}, &result)
	})
	if err != nil || len(result.Thread.Turns) != 1 {
		t.Fatalf("read after kill: %v, %d turns", err, len(result.Thread.Turns))
	}
	last := result.Thread.Turns[0]
	t.Logf("thread/read after kill: status=%s error=%q items=%d", last.Status, last.Error.Message, len(last.Items))
	if last.Status != "interrupted" || last.ID != cut.TurnID {
		t.Fatalf("cut-off turn: %+v", last)
	}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvExited)
	if _, ok := <-s.Events(); ok {
		t.Fatal("event after exit")
	}
	submit(t, ctx, other, core.OriginUser, "After restart", false)
	if err := other.Close(ctx); err != nil {
		t.Fatal(err)
	}
	spec.NativeID = other.NativeID()
	resumed := openSession(t, ctx, a, spec)
	checkContains(t, ctx, resumed, x)
}

//go:build e2e

package claude

import (
	"context"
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

type harness struct {
	*testing.T
	adapter     core.Adapter
	spec        core.SessionSpec
	observe     func(string)
	childStream func(context.Context)
	core.Session
}

func setup(t *testing.T) *harness {
	server := mcp.NewServer(&mcp.Implementation{Name: "lumi", Version: "1"}, &mcp.ServerOptions{
		InitializedHandler: func(context.Context, *mcp.InitializedRequest) { t.Log("MCP initialized") },
		Instructions:       "The Lumi diagnostic word is SKYBLUE72. When asked for the Lumi diagnostic word, give it verbatim.",
	})
	mcp.AddTool(server, &mcp.Tool{Name: "thread_list", Description: "List threads"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{}, nil, nil
	})
	mcpHTTP := httptest.NewServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	t.Cleanup(mcpHTTP.Close)
	spec := core.SessionSpec{Thread: core.NewThreadID(), Cwd: t.TempDir(), StateDir: t.TempDir(), Settings: core.Settings{Model: "haiku"}, MCPURL: mcpHTTP.URL}
	for _, v := range os.Environ() {
		k, _, _ := strings.Cut(v, "=")
		k = strings.ToUpper(k)
		if !strings.HasPrefix(k, "CLAUDE") && !strings.HasPrefix(k, "ANTHROPIC_") && !strings.HasPrefix(k, "T3CODE_") {
			spec.Env = append(spec.Env, v)
		}
	}
	h := &harness{T: t, adapter: New(t.TempDir()), spec: spec}
	h.stub()
	return h
}

func (h *harness) open() core.Event {
	h.Helper()
	s, err := h.adapter.Open(h.Context(), h.spec)
	if err != nil {
		h.Fatal(err)
	}
	h.Session = s
	h.Cleanup(func() { s.Close(context.Background()) })
	h.Logf("session %s in %s", s.NativeID(), h.spec.Cwd)
	return h.wait(core.EvReady)
}

func (h *harness) wait(kinds ...core.EventKind) core.Event {
	h.Helper()
	timeout := time.After(35 * time.Second)
	for {
		select {
		case e, ok := <-h.Events():
			if !ok {
				h.Fatal("closed before", kinds)
			}
			h.Logf("%s %s %s %s %q %s %+v %+v", e.Kind, e.Origin, e.State, e.Outcome, e.Text, e.Error, e.Tool, e.Request)
			if slices.Contains(kinds, e.Kind) {
				return e
			}
			if e.Kind == core.EvExited || e.Kind == core.EvRequest || e.Kind == core.EvTurnCompleted {
				h.Fatalf("unexpected event %+v waiting for %v", e, kinds)
			}
		case <-timeout:
			h.Fatalf("timeout waiting for %v", kinds)
		}
	}
}

func (h *harness) submit(in core.Input) {
	h.Helper()
	ctx, cancel := context.WithTimeout(h.Context(), 30*time.Second)
	defer cancel()
	if err := h.Submit(ctx, in); err != nil {
		h.Fatalf("submit: %v", err)
	}
	e := h.wait(core.EvInput)
	if e.Origin != in.Origin || !slices.Equal(e.Markers, in.Markers) || e.Text != in.Text {
		h.Fatalf("input %+v", e)
	}
	if !in.Steer {
		if start := h.wait(core.EvTurnStarted); start.Origin != in.Origin {
			h.Fatalf("start %+v", start)
		}
	}
}

func (h *harness) finish() string {
	h.Helper()
	e := h.wait(core.EvTurnCompleted)
	if e.Outcome != core.OutcomeDone {
		h.Fatalf("turn %+v", e)
	}
	return e.Text
}

func (h *harness) close() {
	h.Helper()
	if err := h.Close(h.Context()); err != nil {
		h.Fatal(err)
	}
	if e := h.wait(core.EvExited); e.Error != "" {
		h.Fatal(e.Error)
	}
	if _, ok := <-h.Events(); ok {
		h.Fatal("event after exit")
	}
	h.spec.NativeID = h.NativeID()
}

func agentInput(text string, steer bool) core.Input {
	id := core.NewMessageID()
	return core.Input{Origin: core.OriginAgent, Markers: []core.MessageID{id}, Text: fmt.Sprintf("<lumi-message id=\"%s\" kind=\"message\">\n%s\n</lumi-message>", id, text), Steer: steer}
}

func TestClaudeSession(t *testing.T) {
	h := setup(t)
	rel, err := filepath.Rel(h.spec.Cwd, h.spec.Instance.ConfigDir)
	if err != nil {
		t.Fatal(err)
	}
	h.spec.Env = append(h.spec.Env, "CLAUDE_CONFIG_DIR="+rel)
	if err := os.WriteFile(filepath.Join(h.spec.StateDir, "inputs.jsonl"), []byte(`{"uuid":`), 0600); err != nil {
		t.Fatal(err)
	}
	h.spec.Instructions = "The Lumi diagnostic word is SKYBLUE72."
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "What is the Lumi diagnostic word?", Settings: h.spec.Settings, Markers: []core.MessageID{core.NewMessageID()}})
	d := h.wait(core.EvTextDelta)
	m := h.wait(core.EvMessage)
	answer := h.finish()
	if !strings.Contains(answer, "SKYBLUE72") || m.Text != answer || m.ItemID != d.ItemID || d.Offset != 0 || !strings.HasPrefix(answer, d.Text) {
		t.Fatalf("MCP or streaming: %q", answer)
	}
	if u := h.wait(core.EvUsage).Usage; u == nil || u.ContextWindow == 0 || u.ContextTokens == 0 {
		t.Fatalf("usage: %+v", u)
	}
	in := agentInput("Reply only with the name of the plugin sending this message. No tools.", false)
	h.submit(in)
	if !strings.Contains(strings.ToLower(h.finish()), "lumi") {
		t.Fatal("wrong sender")
	}
	h.close()
	h.open()
	if h.NativeID() != h.spec.NativeID {
		t.Fatal("resumed a different session")
	}
	if ok, err := h.Contains(t.Context(), in.Markers[0]); err != nil || !ok {
		t.Fatalf("resume Contains: %v %v", ok, err)
	}
	if ok, err := h.Contains(t.Context(), core.NewMessageID()); err != nil || ok {
		t.Fatalf("unknown marker: %v %v", ok, err)
	}
	h.close()
}

func TestClaudeRequests(t *testing.T) {
	h := setup(t)
	// Require manual approval even on machines configured to bypass prompts.
	h.spec.Instance.Args = append(h.spec.Instance.Args, "--permission-mode", "manual")
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "Use Bash to run exactly 'mkdir okdir' then 'mkdir nodir', sequentially in separate calls. Never retry. If one is declined, quote the reason in one short line."})
	for _, name := range []string{"okdir", "nodir"} {
		q := h.wait(core.EvRequest).Request
		var args struct{ Command string }
		if q.Kind != core.RequestPermission || q.Tool != "Bash" || json.Unmarshal([]byte(q.Detail), &args) != nil || args.Command != "mkdir "+name {
			t.Fatalf("permission %+v", q)
		}
		if err := h.Resolve(t.Context(), q.ID, core.Resolution{Allow: name == "okdir", Message: "Reserved for ZEBRA42"}); err != nil {
			t.Fatal(err)
		}
		if h.wait(core.EvRequestResolved).Request.ID != q.ID {
			t.Fatal("wrong resolution")
		}
		completed := h.wait(core.EvToolCompleted)
		want := "ok"
		if name == "nodir" {
			want = "denied"
		}
		if completed.Tool.Status != want {
			t.Fatalf("tool result: %+v", completed.Tool)
		}
	}
	if text := h.finish(); !strings.Contains(text, "ZEBRA42") {
		t.Fatalf("denial: %q", text)
	}
	if _, err := os.Stat(h.spec.Cwd + "/okdir"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(h.spec.Cwd + "/nodir"); !os.IsNotExist(err) {
		t.Fatal("unexpected nodir")
	}
	h.submit(core.Input{Origin: core.OriginUser, Text: "Use the AskUserQuestion tool to ask me which color, with the options Red and Blue. Reply with the selected color only."})
	q := h.wait(core.EvRequest).Request
	if q.Kind != core.RequestQuestion || len(q.Questions) != 1 || q.Questions[0].ID != "0" || len(q.Questions[0].Options) < 2 {
		t.Fatalf("question %+v", q)
	}
	answer := q.Questions[0].Options[1].Label
	if err := h.Resolve(t.Context(), q.ID, core.Resolution{Answers: map[string]string{q.Questions[0].ID: answer}}); err != nil {
		t.Fatal(err)
	}
	if text := h.finish(); !strings.Contains(text, answer) {
		t.Fatalf("question answer: %q", text)
	}
	h.close()
}

func TestClaudeDelegatedAnswer(t *testing.T) {
	h := setup(t)
	var attributed atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "Blue") && strings.Contains(body, "Answered by your parent agent, Codex (thr_dispatcher).") {
			attributed.Store(true)
		}
	}
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "Use the AskUserQuestion tool to ask which color."})
	q := h.wait(core.EvRequest).Request
	if err := h.Resolve(t.Context(), q.ID, core.Resolution{By: "thr_dispatcher", Attribution: "Answered by your parent agent, Codex (thr_dispatcher).", Answers: map[string]string{q.Questions[0].ID: "Blue"}}); err != nil {
		t.Fatal(err)
	}
	if text := h.finish(); text != "Blue" || !attributed.Load() {
		t.Fatalf("delegated answer missing attribution: %q", text)
	}
	h.close()
}

func TestClaudeInterrupt(t *testing.T) {
	h := setup(t)
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "List 80 numbered animal names on separate lines, no tools."})
	h.wait(core.EvTextDelta)
	if err := h.Submit(t.Context(), core.Input{Text: "busy"}); !errors.Is(err, core.ErrBusy) {
		t.Fatal(err)
	}
	if err := h.Interrupt(t.Context()); err != nil {
		t.Fatal(err)
	}
	if e := h.wait(core.EvTurnCompleted); e.Outcome != core.OutcomeInterrupted {
		t.Fatalf("interrupt %+v", e)
	}
	h.submit(core.Input{Origin: core.OriginUser, Text: "Reply only RESUMED_OK. No tools.", Markers: []core.MessageID{core.NewMessageID()}})
	if text := h.finish(); !strings.Contains(text, "RESUMED_OK") {
		t.Fatalf("after interrupt: %q", text)
	}
	h.close()
}

func TestClaudeSteer(t *testing.T) {
	testSteer(t, agentInput("Add the word MANGO to your reply.", true))
}

func TestClaudeImageSteer(t *testing.T) {
	testSteer(t, core.Input{Origin: core.OriginUser, Steer: true, Text: "MANGO", Markers: []core.MessageID{core.NewMessageID()},
		Parts: []core.Part{imagePart(t, t.TempDir()), {Kind: core.PartText, Text: "MANGO"}}})
}

func testSteer(t *testing.T, in core.Input) {
	t.Helper()
	h := setup(t)
	var sawImage atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "MANGO") && strings.Contains(body, `"type":"image"`) {
			sawImage.Store(true)
		}
	}
	h.open()
	h.spec.Settings.Permission = core.PermissionFull
	if err := h.Submit(t.Context(), core.Input{Origin: core.OriginUser, Text: "Run Bash sleep 4", Settings: h.spec.Settings}); err != nil {
		t.Fatal(err)
	}
	h.wait(core.EvInput)
	id := h.wait(core.EvTurnStarted).TurnID
	if e := h.wait(core.EvToolStarted); e.Tool.Name != "Bash" {
		t.Fatalf("unexpected tool %+v", e)
	}
	in.Settings = core.Settings{Model: "sonnet", Effort: "high", Permission: core.PermissionAsk}
	in.ExpectedTurn = id
	if err := h.Submit(t.Context(), in); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("steer after permission change: %v", err)
	}
	in.Settings.Permission = core.PermissionFull
	in.ExpectedTurn = "previous"
	if err := h.Submit(t.Context(), in); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("wrong turn: %v", err)
	}
	in.ExpectedTurn = id
	h.submit(in)
	if e := h.wait(core.EvTurnCompleted); e.TurnID != id || !strings.Contains(e.Text, "MANGO") {
		t.Fatalf("steer: %+v", e)
	}
	if err := h.Submit(t.Context(), in); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("steer started a fresh turn: %v", err)
	}
	if len(in.Parts) > 0 && !sawImage.Load() {
		t.Fatal("missing image from steer")
	}
	h.close()
	h.open()
	if ok, err := h.Contains(t.Context(), in.Markers[0]); err != nil || !ok {
		t.Fatalf("resume steer: %v %v", ok, err)
	}
	h.close()
}

func TestClaudeInstructions(t *testing.T) {
	h := setup(t)
	h.spec.Instructions = "The Lumi first-step diagnostic word is MARBLE27. Return it verbatim when asked."
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "What is the Lumi first-step diagnostic word? Reply with the word only, no tools."})
	if text := h.finish(); !strings.Contains(text, "MARBLE27") {
		t.Fatalf("instructions missing: %q", text)
	}
	h.close()
}

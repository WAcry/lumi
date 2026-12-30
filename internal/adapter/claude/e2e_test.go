//go:build e2e

package claude

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/terminal"
	"github.com/WAcry/lumi/internal/core"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type loopback struct{}

func (loopback) Mount(h http.Handler) (string, func()) {
	path := "/" + rand.Text()
	server := httptest.NewServer(http.StripPrefix(path, h))
	return server.URL + path + "/", server.Close
}

type harness struct {
	*testing.T
	adapter core.Adapter
	spec    core.SessionSpec
	observe func(string)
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
	spec := core.SessionSpec{Thread: core.NewThreadID(), Cwd: t.TempDir(), StateDir: t.TempDir(), Settings: core.Settings{Model: "haiku"}, MCPURL: mcpHTTP.URL, Loopback: loopback{}}
	// Match lumid's removal of enclosing session variables in a standalone test.
	for _, v := range os.Environ() {
		k, _, _ := strings.Cut(v, "=")
		switch strings.ToUpper(k) {
		case "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION":
			continue
		}
		spec.Env = append(spec.Env, v)
	}
	h := &harness{T: t, adapter: New(t.TempDir()), spec: spec}
	if os.Getenv("LUMI_LIVE_E2E") != "1" {
		h.stub()
	}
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
	e := h.wait(core.EvReady, core.EvRequest)
	if e.Kind == core.EvRequest {
		if e.Request.Kind != core.RequestTrust {
			h.Fatal(e)
		}
		if err := s.Resolve(h.Context(), e.Request.ID, core.Resolution{Allow: true}); err != nil {
			h.Fatal(err, s.Terminal().Text())
		}
		h.wait(core.EvRequestResolved)
		e = h.wait(core.EvReady)
	}
	return e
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
				h.Fatalf("unexpected event %+v waiting for %v\n%s", e, kinds, h.Terminal().Text())
			}
		case <-timeout:
			h.Fatalf("timeout waiting for %v\n%s", kinds, h.Terminal().Text())
		}
	}
}

func (h *harness) submit(in core.Input) {
	h.Helper()
	ctx, cancel := context.WithTimeout(h.Context(), 30*time.Second)
	defer cancel()
	if err := h.Submit(ctx, in); err != nil {
		h.Fatalf("submit: %v\n%s", err, h.Terminal().Text())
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
	h.open()
	if err := h.Session.(*session).paste("What is the Lumi diagnostic word given by the lumi MCP server instructions? Reply only with the word, no tools."); err != nil {
		t.Fatal(err)
	}
	h.wait(core.EvTurnStarted)
	if err := h.Submit(t.Context(), core.Input{Text: "busy", Origin: core.OriginUser}); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("busy: %v", err)
	}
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
	// Only this test opts in to manual approval, including on machines
	// configured to bypass prompts by default.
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

func TestClaudeInterrupt(t *testing.T) {
	h := setup(t)
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "List 80 numbered animal names on separate lines, no tools."})
	h.wait(core.EvTextDelta)
	if err := h.Interrupt(t.Context()); err != nil {
		t.Fatal(err)
	}
	if e := h.wait(core.EvTurnCompleted); e.Outcome != core.OutcomeInterrupted {
		t.Fatalf("interrupt %+v", e)
	}
	if err := h.Submit(t.Context(), agentInput("Reply only STOP", false)); !errors.Is(err, core.ErrRejected) || !strings.Contains(err.Error(), "stopped") {
		t.Fatalf("agent after Esc: %v", err)
	}
	h.submit(core.Input{Origin: core.OriginUser, Text: "Reply only PASTE_OK. No tools.", Markers: []core.MessageID{core.NewMessageID()}})
	if text := h.finish(); !strings.Contains(text, "PASTE_OK") {
		t.Fatalf("paste: %q", text)
	}
	h.close()
}

func TestClaudeSteer(t *testing.T) {
	h := setup(t)
	h.open()
	if _, err := h.Terminal().Write([]byte("Run Bash 'sleep 4' in foreground then say DONE.\r")); err != nil {
		t.Fatal(err)
	}
	if e := h.wait(core.EvInput); e.Origin != core.OriginUser || len(e.Markers) != 0 {
		t.Fatalf("terminal input: %+v", e)
	}
	id := h.wait(core.EvTurnStarted).TurnID
	if e := h.wait(core.EvToolStarted); e.Tool.Name != "Bash" {
		t.Fatalf("unexpected tool %+v", e)
	}
	in := agentInput("Add the word MANGO to your reply.", true)
	if err := h.Submit(t.Context(), core.Input{Origin: core.OriginUser, Steer: true, Parts: []core.Part{{Kind: core.PartImage, Path: "queued.png"}}}); !errors.Is(err, core.ErrBusy) {
		t.Fatalf("attachment steer: %v", err)
	}
	in.Settings = core.Settings{Model: "sonnet", Effort: "high", Permission: core.PermissionEdits}
	h.submit(in)
	s := h.Session.(*session)
	s.mu.Lock()
	chosen := s.chosen
	s.mu.Unlock()
	if chosen != h.spec.Settings {
		t.Fatal("steer changed settings", chosen)
	}
	if e := h.wait(core.EvTurnCompleted); e.TurnID != id || !strings.Contains(e.Text, "MANGO") {
		t.Fatalf("steer: %+v", e)
	}
	h.close()
	h.open()
	if ok, err := h.Contains(t.Context(), in.Markers[0]); err != nil || !ok {
		t.Fatalf("resume steer: %v %v", ok, err)
	}
	h.close()
}

func TestClaudeRepaint(t *testing.T) {
	h := setup(t)
	h.open()
	term := h.Terminal()
	first, _, cancel, _ := term.Attach()
	cancel()
	t.Logf("initial repaint: %d bytes", len(first))
	const draft = "lumi reconnect sample"
	time.Sleep(500 * time.Millisecond)
	if _, err := term.Write([]byte(draft)); err != nil {
		t.Fatal(err)
	}
	waitFor := func(check func(string) bool) {
		t.Helper()
		for range 50 {
			if check(term.Text()) {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatal("screen did not redraw", term.Text())
	}
	checkRepaint := func() {
		t.Helper()
		// The welcome logo animates, including during a resize. Compare
		// each complete replay with the screen from the same frame.
		for range 20 {
			paint, live, cancel, _ := term.Attach()
			want := term.Text()
			cancel()
			if len(live) > 0 {
				continue
			}
			if got := replay(t, paint).String(); got != want {
				t.Fatalf("repaint differs\n%s\noriginal\n%s", got, want)
			}
			t.Logf("repaint: %d bytes", len(paint))
			return
		}
		t.Fatal("no stable frame for replay")
	}
	waitFor(func(text string) bool { return strings.Contains(text, draft) })
	time.Sleep(350 * time.Millisecond)
	checkRepaint()
	if err := term.Resize(90, 32); err != nil {
		t.Fatal(err)
	}
	waitFor(func(text string) bool {
		return strings.Contains(text, strings.Repeat("─", 90)) && !strings.Contains(text, strings.Repeat("─", 91))
	})
	if err := term.Resize(terminal.Cols, terminal.Rows); err != nil {
		t.Fatal(err)
	}
	waitFor(func(text string) bool {
		return strings.Contains(text, strings.Repeat("─", terminal.Cols)) && strings.Contains(text, draft)
	})
	time.Sleep(350 * time.Millisecond)
	checkRepaint()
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

func TestClaudeNativeApproval(t *testing.T) {
	h := setup(t)
	h.spec.Instance.Args = append(h.spec.Instance.Args, "--permission-mode", "manual")
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "Use Bash to run exactly 'mkdir native_test' once. If refused stop. Say OK when done."})
	req := h.wait(core.EvRequest).Request
	var args struct{ Command string }
	if req.Kind != core.RequestPermission || req.Tool != "Bash" || json.Unmarshal([]byte(req.Detail), &args) != nil || args.Command != "mkdir native_test" {
		t.Fatal(req)
	}
	term := h.Terminal()
	for range 50 {
		if strings.Contains(term.Text(), "Do you want to proceed?") {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	time.Sleep(250 * time.Millisecond)
	if !strings.Contains(term.Text(), "1. Yes") {
		t.Fatal(term.Text())
	}
	if _, err := term.Write([]byte("1")); err != nil {
		t.Fatal(err)
	}
	if e := h.wait(core.EvRequestResolved); e.Request.ID != req.ID {
		t.Fatal(e)
	}
	h.finish()
	if _, err := os.Stat(h.spec.Cwd + "/native_test"); err != nil {
		t.Fatal(err)
	}
	h.close()
}

func TestClaudeDeclineTrust(t *testing.T) {
	h := setup(t)
	s, err := h.adapter.Open(t.Context(), h.spec)
	if err != nil {
		t.Fatal(err)
	}
	h.Session = s
	t.Cleanup(func() { s.Close(context.Background()) })
	e := h.wait(core.EvRequest, core.EvReady)
	if e.Kind == core.EvReady {
		t.Skip("temporary folder already trusted")
	}
	if e.Request.Kind != core.RequestTrust {
		t.Fatal(e)
	}
	if err := h.Resolve(t.Context(), e.Request.ID, core.Resolution{}); err != nil {
		t.Fatal(err)
	}
	h.wait(core.EvRequestResolved)
	h.wait(core.EvExited)
	if _, ok := <-h.Events(); ok {
		t.Fatal("event after exit")
	}
}

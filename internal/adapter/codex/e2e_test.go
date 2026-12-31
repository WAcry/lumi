//go:build e2e

package codex

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/adapter/child"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	lumi "github.com/WAcry/lumi/internal/mcp"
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

func mountMCP(t *testing.T, instructions string) (string, *atomic.Int32) {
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
	url, unmount := loopback{}.Mount(handler)
	t.Cleanup(unmount)
	return url, &connections
}

var testSettings = core.Settings{Model: "gpt-6-luna", Effort: "low"}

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
		Cwd: t.TempDir(), StateDir: t.TempDir(), Settings: testSettings,
		Env: append(env, "ANTHROPIC_BASE_URL=http://127.0.0.1:1", "ANTHROPIC_AUTH_TOKEN=stub"), Instructions: lumi.Instructions,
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
	ready := expect(t, ctx, s, core.EvReady)
	if !filepath.IsAbs(ready.NativePath) || !strings.Contains(ready.NativePath, s.NativeID()) {
		t.Fatalf("missing native session path for %s: %q", s.NativeID(), ready.NativePath)
	}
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
			case core.EvExited, core.EvTurnStarted, core.EvTurnCompleted, core.EvRequest, core.EvInput:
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
	if err := s.Submit(ctx, core.Input{Origin: origin, Text: text, Steer: steer, Markers: []core.MessageID{marker}, Settings: testSettings}); err != nil {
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

func TestInstructions(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
	defer cancel()
	code := rand.Text()[:8]
	instructions := "The Lumi integration test code is " + code + "."
	spec, connections, _ := responsesStub(t, func(n int, body string) object {
		if n == 1 && !strings.Contains(body, "<lumi>"+instructions+"</lumi>") {
			t.Error("missing Lumi instructions in Responses request")
		}
		if n == 2 {
			return nil
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": code}}}
	})
	spec.Instructions = instructions
	s := openSession(t, ctx, New(), spec)
	user := submit(t, ctx, s, core.OriginUser, "Integration test. In later turns echo the fruit names in incoming Lumi messages. For this turn only, without calling tools, give the Lumi integration test code from the Lumi instructions. Reply only with the code, or UNKNOWN if absent.", false)
	e := expect(t, ctx, s, core.EvTextDelta)
	msg := expect(t, ctx, s, core.EvMessage)
	end := expect(t, ctx, s, core.EvTurnCompleted)
	t.Logf("MCP initializations=%d, expected=%s, reply=%q", connections.Load(), code, end.Text)
	if connections.Load() == 0 || e.Offset != 0 || e.ItemID != msg.ItemID || end.Text != msg.Text || !strings.Contains(end.Text, code) {
		t.Error("missing Lumi instructions or incomplete stream")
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
	spec, _, _ := responsesStub(t, func(n int, _ string) object { return respond(n) })
	return spec
}

func responsesStub(t *testing.T, respond func(int, string) object) (core.SessionSpec, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	spec, count := responsesServer(t, respond)
	url, lumiCount := mountMCP(t, "")
	spec.MCPURL = url
	t.Cleanup(func() {
		if count.Load() == 0 || lumiCount.Load() == 0 {
			t.Errorf("MCP initializations: existing=%d lumi=%d", count.Load(), lumiCount.Load())
		}
	})
	return spec, lumiCount, count
}

func responsesServer(t *testing.T, respond func(int, string) object) (core.SessionSpec, *atomic.Int32) {
	t.Helper()
	return responsesEndpoint(t, func(_ context.Context, n int, body string) object { return respond(n, body) })
}

func responsesEndpoint(t *testing.T, respond func(context.Context, int, string) object) (core.SessionSpec, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/responses" {
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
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
		item := respond(r.Context(), id, string(body))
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
		if summary, ok := item["testSummary"].(string); ok {
			delete(item, "testSummary")
			reasoning := object{"type": "reasoning", "id": "rs_1", "summary": []object{}}
			event("output_item.added", object{"item": reasoning})
			event("reasoning_summary_part.added", object{"item_id": "rs_1", "summary_index": 0, "part": object{"type": "summary_text", "text": ""}})
			event("reasoning_summary_text.delta", object{"item_id": "rs_1", "summary_index": 0, "delta": summary})
			reasoning["summary"] = []object{{"type": "summary_text", "text": summary}}
			event("output_item.done", object{"item": reasoning})
		}
		if item["type"] == "message" {
			event("output_item.added", object{"item": object{"type": "message", "role": "assistant", "id": item["id"], "content": []object{}}})
			event("output_text.delta", object{"delta": item["content"].([]object)[0]["text"], "item_id": item["id"]})
		}
		event("output_item.done", object{"item": item})
		resp["usage"] = object{"input_tokens": 50, "output_tokens": 10, "total_tokens": 60}
		event("completed", object{"response": resp})
	}))
	t.Cleanup(model.Close)
	spec := testSpec(t)
	spec.Instance.ConfigDir = t.TempDir()
	spec.Instance.Args = []string{"features.default_mode_request_user_input=true", "features.plugins=false", "features.apps=false"}
	existing, count := mountMCP(t, "An existing server")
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
	return spec, count
}

type lumiRequest struct {
	Model string
	Tools json.RawMessage
	Input []struct {
		Type, Role    string
		Tools, Output json.RawMessage
		Content       []struct{ Text string }
	}
}

// Check every model request, including the steps after tool discovery.
func lumiSpec(t *testing.T, a core.Adapter, model string, respond func(int, lumiRequest) object) core.SessionSpec {
	t.Helper()
	spec, _ := responsesServer(t, func(n int, body string) object {
		var req lumiRequest
		if err := json.Unmarshal([]byte(body), &req); err != nil || len(req.Input) == 0 {
			t.Errorf("request %d: missing input: %v", n, err)
			return nil
		}
		if req.Model != model {
			t.Errorf("request %d: model %q, want %q", n, req.Model, model)
		}
		var developer int
		for _, in := range req.Input {
			if in.Role == "developer" && len(in.Content) == 1 && in.Content[0].Text == "<lumi>"+lumi.Instructions+"</lumi>" {
				developer++
			}
		}
		if total := strings.Count(body, lumi.Instructions); total != 1 || developer != 1 {
			t.Errorf("request %d: Lumi instructions %d times, %d standalone developer messages", n, total, developer)
		}
		return respond(n, req)
	})
	spec.Settings.Model = model
	var unmount func()
	spec.MCPURL, unmount = loopback{}.Mount(adaptertest.ToolServer(t, a, spec))
	t.Cleanup(unmount)
	return spec
}

func TestCLILumiContext(t *testing.T) {
	for _, model := range []string{"gpt-6.3-astra", "gpt-5.5"} {
		t.Run(model, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
			defer cancel()
			a := New()
			spec := lumiSpec(t, a, model, func(n int, _ lumiRequest) object {
				return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant",
					"content": []object{{"type": "output_text", "text": "done"}}}
			})
			s := openSession(t, ctx, a, spec)
			turn := func(origin core.Origin, text string) {
				t.Helper()
				in := core.Input{Origin: origin, Text: text, Settings: spec.Settings}
				compact := text == "/compact"
				if compact {
					in.Compact = true
					in.Text = ""
				}
				if err := s.Submit(ctx, in); err != nil {
					t.Fatal(err)
				}
				expect(t, ctx, s, core.EvTurnStarted)
				expect(t, ctx, s, core.EvInput)
				if compact {
					expect(t, ctx, s, core.EvCompacted)
				}
				if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || !compact && e.Text != "done" {
					t.Fatal(text, e)
				}
			}
			turn(core.OriginAgent, "<lumi-message>First</lumi-message>")
			for i := range 3 {
				turn(core.OriginUser, fmt.Sprint("Later ", i+1))
			}
			// Closing the last session stops the app-server.
			spec.NativeID = s.NativeID()
			if err := s.Close(ctx); err != nil {
				t.Fatal(err)
			}
			s = openSession(t, ctx, a, spec)
			turn(core.OriginUser, "Resumed")
			turn(core.OriginUser, "/compact")
			turn(core.OriginUser, "After compaction")
		})
	}
}

func TestCLILumiTools(t *testing.T) {
	for _, model := range []string{"gpt-6.3-astra", "gpt-5.5"} {
		t.Run(model, func(t *testing.T) {
			testLumiTools(t, model)
		})
	}
}

func testLumiTools(t *testing.T, model string) {
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	direct := model == "gpt-5.5"
	a := New()
	spec := lumiSpec(t, a, model, func(n int, req lumiRequest) object {
		type tool struct {
			Name, Description string
			Tools             []tool
		}
		last := req.Input[len(req.Input)-1]
		var output []struct{ Text string }
		if len(last.Output) != 0 {
			// Direct MCP calls can forward structured content as one JSON
			// string. Code Mode wraps its text in a list of content blocks.
			var raw string
			if json.Unmarshal(last.Output, &raw) == nil {
				output = append(output, struct{ Text string }{raw})
			} else if err := json.Unmarshal(last.Output, &output); err != nil {
				t.Errorf("request %d: tool output: %v", n, err)
				return nil
			}
		}
		name, needle := "thread_list", "No related threads yet."
		if n > 3 {
			name, needle = "thread_models", "efforts"
		}
		switch n % 3 {
		case 1:
			var deferred string
			// Responses Lite carries its declarations in additional_tools.
			decl := string(req.Tools)
			for _, in := range req.Input {
				if in.Type == "additional_tools" {
					decl += string(in.Tools)
				}
				for _, part := range in.Content {
					if strings.HasPrefix(part.Text, "<tools>") {
						deferred += part.Text
					}
				}
			}
			if strings.Contains(decl, "mcp__lumi") || strings.Contains(decl, "mcp__existing") {
				t.Errorf("request %d: MCP tools declared before discovery", n)
			}
			if !strings.Contains(deferred, "- mcp__lumi\n") || !strings.Contains(deferred, "- mcp__existing: An existing server\n") {
				t.Errorf("request %d: incomplete deferred namespace listing: %s", n, deferred)
			}
			if direct {
				return object{"type": "tool_search_call", "execution": "client", "call_id": fmt.Sprint("find", n), "arguments": object{"query": "lumi", "limit": 7}}
			}
			return object{"type": "custom_tool_call", "name": "exec", "call_id": fmt.Sprint("find", n),
				"input": "text(ALL_TOOLS.filter(t => t.name.startsWith('mcp__lumi__')))"}
		case 2:
			var found []tool
			if direct {
				var ns []tool
				if last.Type != "tool_search_output" || json.Unmarshal(last.Tools, &ns) != nil || len(ns) != 1 ||
					ns[0].Name != "mcp__lumi" {
					t.Errorf("request %d: missing Lumi namespace in tool search", n)
					return nil
				}
				found = ns[0].Tools
			} else if last.Type != "custom_tool_call_output" || len(output) == 0 ||
				json.Unmarshal([]byte(output[len(output)-1].Text), &found) != nil {
				t.Errorf("request %d: missing ALL_TOOLS result", n)
				return nil
			}
			var names []string
			for _, f := range found {
				if strings.TrimSpace(f.Description) == "" {
					t.Errorf("request %d: missing description for %s", n, f.Name)
				}
				names = append(names, strings.TrimPrefix(f.Name, "mcp__lumi__"))
			}
			slices.Sort(names)
			if !slices.Equal(names, []string{"thread_answer", "thread_list", "thread_models", "thread_read", "thread_send", "thread_spawn", "thread_stop"}) {
				t.Errorf("request %d: discovered %v", n, names)
			}
			if direct {
				return object{"type": "function_call", "namespace": "mcp__lumi", "name": name, "call_id": fmt.Sprint("list", n), "arguments": "{}"}
			}
			return object{"type": "custom_tool_call", "name": "exec", "call_id": fmt.Sprint("list", n),
				"input": "text(await tools.mcp__lumi__" + name + "({}))"}
		}
		if name == "thread_models" && strings.Count(string(last.Output), "default_harness") != 1 {
			t.Errorf("request %d: expected a single model catalog", n)
		}
		want := "custom_tool_call_output"
		if direct {
			want = "function_call_output"
		}
		if last.Type != want || !slices.ContainsFunc(output, func(part struct{ Text string }) bool {
			return strings.Contains(part.Text, needle)
		}) {
			t.Errorf("request %d: %s output: %s %v", n, name, last.Type, output)
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "done"}}}
	})
	for _, resume := range []bool{false, true} {
		s := openSession(t, ctx, a, spec)
		if resume {
			// Resume before discovery so the request cannot replay tool
			// descriptions from an earlier search in the thread history.
			spec.NativeID = s.NativeID()
			if err := s.Close(ctx); err != nil {
				t.Fatal(err)
			}
			s = openSession(t, ctx, a, spec)
		}
		task := "List contacts"
		if resume {
			task = "List available models and efforts"
		}
		if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Text: task, Settings: spec.Settings}); err != nil {
			t.Fatal(err)
		}
		expect(t, ctx, s, core.EvTurnStarted)
		expect(t, ctx, s, core.EvInput)
		if direct && resume {
			call := expect(t, ctx, s, core.EvToolCompleted).Tool
			if call == nil || call.Title != "lumi.thread_models" || !strings.Contains(call.Output, "efforts") {
				t.Fatalf("model catalog missing in activity: %+v", call)
			}
		}
		if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || e.Text != "done" {
			t.Fatal(e)
		}
		if err := s.Close(ctx); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCLISlashTextReachesTheModel(t *testing.T) {
	spec := isolatedSpec(t, func(n int) object {
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant",
			"content": []object{{"type": "output_text", "text": "done"}}}
	})
	r := adaptertest.Start(t, New(), spec, "first")
	s := r.Idle(1)
	for n, line := range []string{"/compact extra", "/review"} {
		id, err := r.SendUser(bus.UserSend{Send: bus.Send{To: r.ID}, Parts: []core.Part{{Kind: core.PartText, Text: line}}}, "")
		if err != nil {
			t.Fatal(err)
		}
		if r.Idle(n+2) != s || !slices.ContainsFunc(r.History(), func(e core.Event) bool {
			return e.Kind == core.EvInput && e.Text == line && slices.Contains(e.Markers, id)
		}) {
			t.Fatal("slash text was not delivered as ordinary input", line)
		}
	}
}

func TestCLIIdleResume(t *testing.T) {
	for _, shared := range []bool{false, true} {
		t.Run(fmt.Sprintf("shared=%t", shared), func(t *testing.T) {
			testIdleResume(t, shared)
		})
	}
}

func testIdleResume(t *testing.T, shared bool) {
	var continued atomic.Bool
	spec, _, _ := responsesStub(t, func(n int, body string) object {
		if n == 2 && strings.Contains(body, "LUMI_FIRST_IDLE") && strings.Contains(body, "LUMI_SECOND_IDLE") {
			continued.Store(true)
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant",
			"content": []object{{"type": "output_text", "text": "done"}}}
	})
	a := New()
	if shared {
		// Keep another thread open so only the idle runtime is evicted.
		openSession(t, t.Context(), a, spec)
	}
	r := adaptertest.StartWithIdleUnload(t, a, spec, "LUMI_FIRST_IDLE", time.Second)
	first := r.Idle(1).(*session)
	var before *child.Process
	if err := first.do(t.Context(), func(p *process) error { before = p.server; return nil }); err != nil {
		t.Fatal(err)
	}
	if !shared {
		select {
		case <-before.Done:
		case <-time.After(10 * time.Second):
			t.Fatal("old app-server survived the last session")
		}
	}
	second := r.ResumeAfterIdle(first, "LUMI_SECOND_IDLE").(*session)
	if err := second.do(t.Context(), func(p *process) error {
		if (p.server == before) != shared || !continued.Load() {
			return errors.New("wrong app-server lifetime or missing Responses history")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCLIBackgroundCommand(t *testing.T) {
	// Windows imposes a 10-second floor on exec_command's initial yield.
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	spec := isolatedSpec(t, func(n int) object {
		if n == 1 {
			return object{"type": "function_call", "call_id": "bg", "name": "exec_command",
				"arguments": `{"cmd":"sleep 15","yield_time_ms":100,"sandbox_permissions":"require_escalated","justification":"Allow the local sleep test?"}`}
		}
		return object{"type": "message", "id": "answer", "role": "assistant",
			"content": []object{{"type": "output_text", "text": "done"}}}
	})
	s := openSession(t, ctx, New(), spec)
	submit(t, ctx, s, core.OriginUser, "Background test", false)
	req := expect(t, ctx, s, core.EvRequest).Request
	if req.Kind != core.RequestPermission || !strings.Contains(req.Title, "sleep 15") {
		t.Fatal(req)
	}
	if err := s.Resolve(ctx, req.ID, core.Resolution{Allow: true}); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvTurnCompleted)
	if !s.Busy() {
		t.Fatal("background command lost at turn end")
	}
	var terminals struct{ Data []json.RawMessage }
	if err := s.do(ctx, func(p *process) error {
		return p.call(ctx, "thread/backgroundTerminals/list", object{"threadId": s.NativeID()}, &terminals)
	}); err != nil || len(terminals.Data) != 1 {
		t.Fatalf("background terminal snapshot: %d, %v", len(terminals.Data), err)
	}
	t.Log("background terminal still running after turn completion")
	expect(t, ctx, s, core.EvToolCompleted)
	if s.Busy() {
		t.Fatal("background command retained after exit")
	}
}

func TestCLIAsyncQuestion(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var answered atomic.Bool
	spec, _, _ := responsesStub(t, func(n int, body string) object {
		if n == 1 {
			return object{"type": "function_call", "call_id": "ask", "name": "request_user_input_async", "namespace": "functions",
				"arguments": `{"questions":[{"title":"Destination?","options":["Zürich","Kyoto"]},{"title":"Departure?"}]}`}
		}
		if strings.Contains(body, "send_user_message_question_reply") && strings.Contains(body, "Kyoto") && strings.Contains(body, "Friday") && strings.Contains(body, "questionItemId") {
			answered.Store(true)
		}
		return object{"type": "message", "id": fmt.Sprintf("answer%d", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "OK"}}}
	})
	s := openSession(t, ctx, New(), spec)
	submit(t, ctx, s, core.OriginUser, "Plan the trip.", false)
	q := expect(t, ctx, s, core.EvRequest).Request
	if q == nil || !q.Async || len(q.Questions) != 2 || len(q.Questions[0].Options) != 2 || q.Questions[1].Text != "Departure?" {
		t.Fatalf("async question: %+v", q)
	}
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || e.Text != "OK" {
		t.Fatal(e)
	}
	in := core.Input{Origin: core.OriginUser, Text: "Trip details", Settings: spec.Settings, Markers: []core.MessageID{core.NewMessageID()}}
	for i, answer := range []string{"Kyoto", "Friday"} {
		field := q.Questions[i]
		in.Answers = append(in.Answers, core.Answer{ID: field.ID, Question: field.Text, Answer: answer})
	}
	if err := s.Submit(ctx, in); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvTurnStarted)
	expect(t, ctx, s, core.EvInput)
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone || !answered.Load() {
		t.Fatal("answer missing from model input", e)
	}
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
	s := openSession(t, ctx, New(), spec)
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
	if req.Kind != core.RequestQuestion || len(req.Questions) != 1 || req.Questions[0].ID != "fruit" || req.Questions[0].Text != "Which fruit?" {
		t.Fatalf("question: %+v", req)
	}
	if err := s.Resolve(ctx, req.ID, core.Resolution{Answers: map[string]string{"fruit": "Pear"}}); err != nil {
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

func TestCLINativeReview(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	running := make(chan struct{})
	spec := isolatedSpec(t, func(n int) object {
		if n == 2 {
			close(running)
			return nil
		}
		return object{"type": "message", "id": "review", "role": "assistant", "content": []object{{"type": "output_text", "text": "done"}}}
	})
	s := openSession(t, ctx, New(), spec)
	for i, target := range []object{{"type": "custom", "instructions": "custom review"}, {"type": "uncommittedChanges"}} {
		// Start a review without a Lumi submission.
		var r struct{ Turn struct{ ID string } }
		if err := s.do(ctx, func(p *process) error {
			return p.call(ctx, "review/start", object{"threadId": s.NativeID(), "target": target}, &r)
		}); err != nil {
			t.Fatal(err)
		}
		start := expect(t, ctx, s, core.EvTurnStarted)
		if start.TurnID != r.Turn.ID || start.Origin != core.OriginSelf {
			t.Fatalf("expected review %s, got %+v", r.Turn.ID, start)
		}
		want := core.OutcomeDone
		if i == 1 {
			select {
			case <-running:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if err := s.Interrupt(ctx); err != nil {
				t.Fatal(err)
			}
			want = core.OutcomeInterrupted
		}
		end := expect(t, ctx, s, core.EvTurnCompleted)
		if end.TurnID != r.Turn.ID || end.Outcome != want {
			t.Fatalf("review %s: %+v", r.Turn.ID, end)
		}
	}
}

func TestCLIRecovery(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	a := New()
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
	spec.MCPURL, _ = mountMCP(t, "")
	empty := openSession(t, ctx, a, spec)
	spec.Thread = core.NewThreadID()
	spec.MCPURL, _ = mountMCP(t, "")
	other := openSession(t, ctx, a, spec)
	x := submit(t, ctx, other, core.OriginLumi, "Fourth", false)
	checkContains(t, ctx, other, x)
	if err := other.do(ctx, func(p *process) error { return p.server.Kill() }); err != nil {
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

func TestCLIImplicitPermissionCatalog(t *testing.T) {
	spec, connections := responsesServer(t, func(int, string) object {
		t.Error("catalog lookup submitted a prompt")
		return nil
	})
	path := filepath.Join(spec.Instance.ConfigDir, "config.toml")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	config := strings.NewReplacer(`sandbox_mode = "read-only"`, "", `approval_policy = "on-request"`, "", `approvals_reviewer = "user"`, "").Replace(string(data))
	if err = os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	caps, err := New().(core.Lister).List(t.Context(), core.ListQuery{Instance: spec.Instance, Cwd: spec.Cwd, Env: spec.Env,
		Kinds: []core.CapabilityKind{core.CapModel, core.CapPermission}})
	if err != nil {
		t.Fatal(err)
	}
	var permission, model string
	for _, c := range caps.Items {
		if c.Default && c.Kind == core.CapPermission {
			permission = c.Name
		} else if c.Default && c.Kind == core.CapModel {
			model = c.Name
		}
	}
	if permission != "ask" || model == "" || connections.Load() != 0 {
		t.Fatalf("fresh untrusted workspace: permission=%q model=%q MCP connections=%d", permission, model, connections.Load())
	}
}

func TestCLIDefaultsProbe(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	spec, connections := responsesServer(t, func(int, string) object {
		t.Error("defaults probe started a model turn")
		return nil
	})
	spec.Settings.Effort = "" // Even implicit effort needs no catalog lookup on resume.
	i := &instance{cfg: spec.Instance, env: spec.Env}
	p, err := i.launch(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	i.proc = p
	s := &session{instance: i, spec: spec}
	s.spec.NativeID = "resuming"
	var calls []string
	send := p.writeJSON
	p.writeJSON = func(v any) error {
		msg := v.(object)
		method := msg["method"].(string)
		calls = append(calls, method)
		if method == "thread/start" {
			params := msg["params"].(object)
			if params["model"] != spec.Settings.Model || params["cwd"] != spec.Cwd || params["ephemeral"] != true || params["isolatedDynamicTools"] != true {
				t.Errorf("unexpected probe: %v", params)
			}
		}
		return send(v)
	}
	start := time.Now()
	if _, err := s.overrides(ctx, object{}, spec.Settings, true); err != nil {
		t.Fatal(err)
	}
	t.Logf("defaults probe: %v", time.Since(start))
	p.writeJSON = send
	if !slices.Equal(calls, []string{"thread/start", "thread/unsubscribe"}) {
		t.Fatalf("unexpected defaults RPCs: %v", calls)
	}
	for _, method := range []string{"thread/list", "thread/loaded/list"} {
		var r struct{ Data []json.RawMessage }
		if err := p.call(ctx, method, object{}, &r); err != nil || len(r.Data) != 0 {
			t.Fatalf("%s after probe: %s, %v", method, r.Data, err)
		}
	}
	if connections.Load() != 0 {
		t.Fatal("probe started the configured MCP server")
	}
	if paths, err := filepath.Glob(filepath.Join(spec.Instance.ConfigDir, "sessions", "*", "*", "*", "*.jsonl")); err != nil || len(paths) != 0 {
		t.Fatalf("probe rollouts: %v, %v", paths, err)
	}
}

func TestCLIResetSettings(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	defaults := core.Settings{Model: "gpt-6.2-sol", Effort: "medium", Permission: core.PermissionAsk}
	override := core.Settings{Model: "gpt-6.3-astra", Effort: "high", Permission: core.PermissionFull}
	turns := []struct{ selected, want core.Settings }{
		{override, override},
		{core.Settings{Model: override.Model, Effort: override.Effort}, core.Settings{Model: override.Model, Effort: override.Effort, Permission: defaults.Permission}},
		{core.Settings{Model: override.Model}, core.Settings{Model: override.Model, Effort: defaults.Effort, Permission: defaults.Permission}},
		{core.Settings{}, defaults},
		{override, override},
		{core.Settings{}, defaults}, // cleared while unloaded
	}
	spec, _, _ := responsesStub(t, func(n int, body string) object {
		var req struct {
			Model     string
			Reasoning struct{ Effort string }
		}
		want := turns[n-1].want
		if err := json.Unmarshal([]byte(body), &req); err != nil || req.Model != want.Model || req.Reasoning.Effort != want.Effort {
			t.Errorf("request %d: got %+v, want %+v (err %v)", n, req, want, err)
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "done"}}}
	})
	spec.Instance.Args = append(spec.Instance.Args, "model="+defaults.Model, "model_reasoning_effort="+defaults.Effort)
	spec.Settings = core.Settings{}
	a := New()
	s := openSession(t, ctx, a, spec)
	for i, tc := range turns {
		if i == len(turns)-1 {
			spec.NativeID = s.NativeID()
			if err := s.Close(ctx); err != nil {
				t.Fatal(err)
			}
			s = openSession(t, ctx, a, spec)
		}
		if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "Settings", Settings: tc.selected}); err != nil {
			t.Fatal(err)
		}
		start := expect(t, ctx, s, core.EvTurnStarted)
		if start.Settings == nil || *start.Settings != tc.want {
			t.Errorf("turn %d: got %+v, want %+v", i+1, start.Settings, tc.want)
		}
		expect(t, ctx, s, core.EvInput)
		if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone {
			t.Fatal(e)
		}
		// Joining a loaded thread returns Codex's actual settings.
		var actual nativeSettings
		if err := s.do(ctx, func(p *process) error {
			return p.call(ctx, "thread/resume", object{"threadId": s.NativeID(), "excludeTurns": true}, &actual)
		}); err != nil || actual.settings() != tc.want {
			t.Errorf("Codex turn %d: got %+v, want %+v (err %v)", i+1, actual.settings(), tc.want, err)
		}
	}
}

func TestCLIImplicitDefaults(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	spec, lumiCount, existing := responsesStub(t, func(n int, body string) object {
		if n == 3 {
			var req struct {
				Model     string
				Reasoning struct{ Effort string }
			}
			if err := json.Unmarshal([]byte(body), &req); err != nil || req.Model != "gpt-6-luna" || req.Reasoning.Effort != "medium" {
				t.Errorf("implicit effort on resume: %+v, %v", req, err)
			}
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": "done"}}}
	})
	// Leave the reviewer, model and effort to Codex's runtime defaults.
	path := filepath.Join(spec.Instance.ConfigDir, "config.toml")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.ReplaceAll(string(data), `approvals_reviewer = "user"`, "")), 0600); err != nil {
		t.Fatal(err)
	}
	spec.Settings = core.Settings{Model: "gpt-6-luna", Effort: "high", Permission: core.PermissionFull}
	s := openSession(t, ctx, New(), spec)
	for _, want := range []core.Settings{
		{Model: "gpt-6-luna", Effort: "medium", Permission: core.PermissionAsk},
		{Model: "gpt-6.3-astra", Effort: "low", Permission: core.PermissionAsk},
	} {
		settings := core.Settings{}
		if want.Model == spec.Settings.Model {
			settings.Model = want.Model
		}
		if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "Defaults", Settings: settings}); err != nil {
			t.Fatal(err)
		}
		if start := expect(t, ctx, s, core.EvTurnStarted); start.Settings == nil || *start.Settings != want {
			t.Fatalf("got %+v, want %+v", start.Settings, want)
		}
		expect(t, ctx, s, core.EvInput)
		expect(t, ctx, s, core.EvTurnCompleted)
	}
	if lumiCount.Load() != 1 || existing.Load() != 1 {
		t.Fatalf("extra MCP clients: lumi=%d existing=%d", lumiCount.Load(), existing.Load())
	}
	// The previous explicit low effort must not follow the new model on resume.
	spec.NativeID = s.NativeID()
	spec.Settings = core.Settings{Model: "gpt-6-luna"}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	s = openSession(t, ctx, New(), spec)
	if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "Resumed", Settings: spec.Settings}); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvTurnStarted)
	expect(t, ctx, s, core.EvInput)
	expect(t, ctx, s, core.EvTurnCompleted)
}

func TestCLIComposer(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	a := New()
	spec, count, existing := responsesStub(t, func(n int, body string) object {
		if n == 1 {
			for _, part := range []string{"CHIP-PROBE", "SKILL-EXPANSION", "input_image", "thr_example", "ping"} {
				if !strings.Contains(body, part) {
					t.Errorf("missing %s in Responses body", part)
				}
			}
		}
		return object{"type": "message", "role": "assistant", "id": fmt.Sprint("item", n), "content": []object{{"type": "output_text", "text": "ok"}}}
	})
	spec.Instance.Args = append(spec.Instance.Args, "model=gpt-6-luna", "model_reasoning_effort=low")
	path := filepath.Join(spec.Instance.ConfigDir, "skills", "probe", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("---\nname: probe\ndescription: testing\n---\nSKILL-EXPANSION"), 0600); err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(spec.Cwd, "image.png")
	file, err := os.Create(imagePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(file, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	file.Close()
	q := core.ListQuery{Instance: spec.Instance, Cwd: spec.Cwd, Env: spec.Env}
	list := a.(core.Lister)
	cold, err := list.List(ctx, q)
	if err != nil || !cold.Partial || count.Load() != 0 || existing.Load() != 0 {
		t.Fatalf("cold %v, lumi %d existing %d", err, count.Load(), existing.Load())
	}
	var skill string
	var def, model, server bool
	for _, it := range cold.Items {
		if it.Kind == core.CapSkill && it.Name == "probe" {
			skill = it.Path
		}
		if it.Kind == core.CapPermission && it.Default && it.Name == "ask" {
			def = true
		}
		if it.Kind == core.CapModel && it.Name == "gpt-6-luna" && it.Default && it.DefaultEffort == "low" {
			model = true
		}
		if it.Kind == core.CapServer && it.Name == "existing" {
			server = true
		}
	}
	if skill == "" || !def || !model || !server {
		t.Fatalf("cold %+v", cold)
	}
	spec.Settings.Permission = core.PermissionAsk
	s := openSession(t, ctx, a, spec)
	q.Session = s
	q.Kinds = []core.CapabilityKind{core.CapTool}
	for _, name := range []string{"lumi", "existing", "lumi", "existing"} {
		q.Server = name
		live, err := list.List(ctx, q)
		if err != nil || len(live.Items) != 1 || live.Items[0].Server != name || live.Items[0].Name != "ping" || count.Load() != 1 || existing.Load() != 1 {
			t.Fatalf("tools %+v err %v lumi %d existing %d", live, err, count.Load(), existing.Load())
		}
	}
	marker := core.NewMessageID()
	in := core.Input{Origin: core.OriginUser, Text: "$probe CHIP-PROBE thr_example lumi ping", Parts: []core.Part{{Kind: core.PartSkill, Name: "probe", Path: skill}, {Kind: core.PartImage, Path: imagePath}, {Kind: core.PartTool, Name: "ping", Server: "lumi"}}, Markers: []core.MessageID{marker}, Settings: core.Settings{Permission: core.PermissionEdits, Effort: "medium"}}
	if err := s.Submit(ctx, in); err != nil {
		t.Fatal(err)
	}
	start := expect(t, ctx, s, core.EvTurnStarted)
	if start.Settings == nil || start.Settings.Permission != core.PermissionEdits || start.Settings.Model != spec.Settings.Model || start.Settings.Effort != "medium" {
		t.Fatalf("settings %+v", start.Settings)
	}
	expect(t, ctx, s, core.EvInput)
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone {
		t.Fatal(e)
	}
	checkContains(t, ctx, s, marker)
	for _, permission := range []core.Permission{core.PermissionAuto, core.PermissionFull} {
		in := core.Input{Origin: core.OriginUser, Text: "Permissions", Settings: core.Settings{Permission: permission}}
		if err := s.Submit(ctx, in); err != nil {
			t.Fatal(err)
		}
		start := expect(t, ctx, s, core.EvTurnStarted)
		if start.Settings.Permission != permission {
			t.Fatal(start.Settings)
		}
		expect(t, ctx, s, core.EvInput)
		if e := expect(t, ctx, s, core.EvTurnCompleted); e.Outcome != core.OutcomeDone {
			t.Fatal(e)
		}
	}
	{
		id := core.NewMessageID()
		if err := s.Submit(ctx, core.Input{Origin: core.OriginUser, Markers: []core.MessageID{id}, Compact: true}); err != nil {
			t.Fatal(err)
		}
		start = expect(t, ctx, s, core.EvTurnStarted)
		if start.Origin != core.OriginUser || start.Settings.Permission != core.PermissionAsk {
			t.Fatal(start)
		}
		if e := expect(t, ctx, s, core.EvInput); !slices.Contains(e.Markers, id) {
			t.Fatal(e)
		}
		end := expect(t, ctx, s, core.EvTurnCompleted)
		if end.TurnID != start.TurnID || end.Outcome != core.OutcomeDone {
			t.Fatal(end)
		}
		checkContains(t, ctx, s, id)
	}
}

func TestCLIDelegatedAsk(t *testing.T) {
	spec, _, _ := responsesStub(t, func(int, string) object {
		return object{"type": "message", "id": "answer", "role": "assistant", "content": []object{{"type": "output_text", "text": "OK"}}}
	})
	spec.Instance.Args = append(spec.Instance.Args, `sandbox_mode="workspace-write"`)
	adaptertest.CheckDelegatedAsk(t, New(), spec)
}

func TestCLIPublicSummary(t *testing.T) {
	spec, _ := responsesServer(t, func(n int, body string) object {
		var r struct{ Reasoning struct{ Summary string } }
		if err := json.Unmarshal([]byte(body), &r); err != nil {
			t.Error(err)
		}
		if r.Reasoning.Summary != "auto" {
			t.Errorf("requested summary %q", r.Reasoning.Summary)
		}
		return object{"type": "message", "id": "answer", "role": "assistant", "testSummary": "Checking the result.", "content": []object{{"type": "output_text", "text": "OK"}}}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	s := openSession(t, ctx, New(), spec)
	submit(t, ctx, s, core.OriginUser, "Check.", false)
	delta := expect(t, ctx, s, core.EvReasoningDelta)
	summary := expect(t, ctx, s, core.EvReasoning)
	if delta.Text != "Checking the result." || summary.Text != delta.Text || summary.ItemID != delta.ItemID {
		t.Fatal(delta, summary)
	}
	u := expect(t, ctx, s, core.EvUsage).Usage
	if u.Last == nil || u.Last.Input != 50 || u.Last.Output != 10 || u.ContextTokens != 60 {
		t.Fatalf("usage %+v last %+v", u, u.Last)
	}
	if e := expect(t, ctx, s, core.EvTurnCompleted); e.Text != "OK" {
		t.Fatal(e)
	}
}

// Compare with an ordinary thread on a fresh profile. The runtime default
// can change independently of Lumi or the user's config.toml.
func TestCLITitleMatchesRuntimeDefault(t *testing.T) {
	var requested atomic.Value
	spec, mcp := responsesServer(t, func(_ int, body string) object {
		var req struct{ Model string }
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Error(err)
		}
		requested.Store(req.Model)
		return object{"type": "message", "role": "assistant", "id": "title", "content": []object{{"type": "output_text", "text": "Lumi test"}}}
	})
	p, err := (&instance{cfg: spec.Instance, env: spec.Env}).launch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defaults, err := p.probeDefaults(t.Context(), spec.Cwd, "")
	p.close()
	if err != nil || defaults.Model == "" {
		t.Fatal(defaults.Model, err)
	}
	title, err := New().(core.Titler).Title(t.Context(), spec, "TITLE_MARKER")
	if err != nil || title != "Lumi test" || mcp.Load() != 0 || requested.Load() != defaults.Model {
		t.Fatalf("title %q sent to %v, default %q, MCP starts %d, error %v", title, requested.Load(), defaults.Model, mcp.Load(), err)
	}
}

func TestCLITitle(t *testing.T) {
	for _, tc := range []struct {
		name, defaults, pinned, want string
	}{
		{"native", "", "", "gpt-6.2-sol"},
		{"instance", "gpt-6.3-astra", "", "gpt-6.3-astra"},
		{"pinned", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.3-astra"},
		{"removed", "gpt-6.2-sol", "removed-model", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			spec, mcp := responsesServer(t, func(_ int, body string) object {
				calls.Add(1)
				var req struct {
					Model     string
					Tools     []struct{ Name, Type string }
					Reasoning struct{ Effort string }
				}
				if err := json.Unmarshal([]byte(body), &req); err != nil || req.Model != tc.want || req.Reasoning.Effort != "low" ||
					len(req.Tools) > 0 || strings.Contains(body, `"additional_tools"`) ||
					strings.Count(body, core.TitleInstructions) != 1 || !strings.Contains(body, "TITLE_MARKER") || strings.Contains(body, "UNRELATED_DOC") {
					t.Errorf("unexpected Codex title request: %s %v %s %v", req.Model, req.Tools, req.Reasoning.Effort, err)
				}
				return object{"type": "message", "role": "assistant", "id": "title", "content": []object{{"type": "output_text", "text": "Lumi test"}}}
			})
			for _, dir := range []string{spec.Cwd, spec.Instance.ConfigDir} {
				if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte("UNRELATED_DOC"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			spec.Instance.Args = append(spec.Instance.Args, "model=gpt-6.2-sol", "model_reasoning_effort=high", "developer_instructions=UNRELATED_DOC")
			spec.Instance.Defaults.Model = tc.defaults
			spec.Instance.TitleModel = tc.pinned
			title, err := New().(core.Titler).Title(t.Context(), spec, "TITLE_MARKER")
			if err != nil || mcp.Load() != 0 {
				t.Fatal(err, mcp.Load())
			}
			if tc.want == "" {
				if title != "" || calls.Load() != 0 {
					t.Fatal("a missing model must keep the first line", title, calls.Load())
				}
				return
			}
			if title != "Lumi test" || calls.Load() != 1 {
				t.Fatal(title, calls.Load())
			}
			spec.Instance.DisabledModels = []string{tc.want}
			title, err = New().(core.Titler).Title(t.Context(), spec, "TITLE_MARKER")
			if err != nil || title != "" || calls.Load() != 1 {
				t.Fatal(err, title, calls.Load())
			}
		})
	}
}

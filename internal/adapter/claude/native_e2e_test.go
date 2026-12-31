//go:build e2e

package claude

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/mcp"
)

func TestClaudeSettingsReset(t *testing.T) {
	h := setup(t)
	h.spec.Settings = core.Settings{Model: "opus", Effort: "high"}
	h.spec.Instance.Args = append(h.spec.Instance.Args, "--permission-mode", "manual")
	if err := os.WriteFile(filepath.Join(h.spec.Instance.ConfigDir, "settings.json"), []byte(`{"model":"sonnet","effortLevel":"medium"}`), 0600); err != nil {
		t.Fatal(err)
	}
	type request struct {
		Model  string
		Output struct{ Effort string } `json:"output_config"`
	}
	requests := make(chan request, 8)
	h.observe = func(body string) {
		if strings.Contains(body, "LUMI_SETTINGS") && !strings.Contains(body, "Write the title") {
			var r request
			if err := json.Unmarshal([]byte(body), &r); err != nil {
				t.Error(err)
			}
			requests <- r
		}
	}
	r := adaptertest.Start(t, h.adapter, h.spec, "LUMI_SETTINGS")
	s := r.Idle(1)
	for i, settings := range []core.Settings{h.spec.Settings, {}, {Model: "opus", Effort: "low", Permission: core.PermissionEdits}, {}} {
		if i > 0 {
			if err := r.Configure(r.ID, bus.SettingsPatch{Model: &settings.Model, Effort: &settings.Effort, Permission: &settings.Permission}, ""); err != nil {
				t.Fatal(err)
			}
			r.Say("LUMI_SETTINGS")
			if r.Idle(i+1) != s {
				t.Fatal("session replaced")
			}
		}
		want := settings
		if settings == (core.Settings{}) {
			want = core.Settings{Model: "sonnet", Effort: "medium", Permission: core.PermissionAsk}
		} else if want.Permission == "" {
			want.Permission = core.PermissionAsk
		}
		thread, _, _ := r.Lookup(r.ID)
		select {
		case req := <-requests:
			if thread.Effective.Permission != want.Permission || thread.Effective.Effort != want.Effort || !strings.Contains(req.Model, want.Model) || req.Output.Effort != want.Effort {
				t.Errorf("turn %d: effective %+v, Messages %+v, want %+v", i+1, thread.Effective, req, want)
			}
		default:
			t.Fatal("missing Messages request")
		}
	}
}

func TestClaudeLumiTools(t *testing.T) {
	h := setup(t)
	h.spec.Env = append(h.spec.Env, "ENABLE_TOOL_SEARCH=true")
	h.spec.Instructions = mcp.Instructions
	h.spec.Settings.Model = "sonnet"
	server := httptest.NewServer(adaptertest.ToolServer(t, h.adapter, h.spec))
	t.Cleanup(server.Close)
	h.spec.MCPURL = server.URL
	requests := make(chan string, 4)
	var gotModels atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "LUMI_LIST_MODELS") && strings.Contains(body, "default_harness") && strings.Contains(body, "efforts") {
			gotModels.Store(true)
		}
		if strings.Contains(body, "LUMI_LIST_THREADS") && !strings.Contains(body, "Write the title") {
			requests <- body
		}
	}
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_LIST_THREADS", Settings: h.spec.Settings})
	result := h.wait(core.EvToolCompleted).Tool
	if result == nil || result.Name != "mcp__lumi__thread_list" || result.Status != "ok" || result.Output != "No related threads yet." {
		t.Fatalf("list: %+v", result)
	}
	h.finish()
	if len(requests) != 2 {
		t.Fatalf("got %d requests, want one before and one after thread_list", len(requests))
	}
	first, second := <-requests, <-requests
	if !strings.Contains(second, result.Output) {
		t.Error("missing thread_list result")
	}
	for i, body := range []string{first, second} {
		if n := strings.Count(body, mcp.Instructions); n != 1 {
			t.Errorf("request %d: got instructions %d times", i+1, n)
		}
	}
	var req struct {
		System []struct{ Text string }
		Tools  []struct {
			Name     string
			Deferred bool `json:"defer_loading"`
		}
	}
	if err := json.Unmarshal([]byte(first), &req); err != nil {
		t.Fatal(err)
	}
	var copies int
	for _, block := range req.System {
		copies += strings.Count(block.Text, mcp.Instructions)
	}
	if copies != 1 {
		t.Errorf("first system prompt contains instructions %d times", copies)
	}
	var search bool
	for _, tool := range req.Tools {
		if tool.Name == "ToolSearch" {
			search = true
		}
		if strings.HasPrefix(tool.Name, "mcp__lumi__") && !tool.Deferred {
			t.Errorf("first request force-loaded %s", tool.Name)
		}
	}
	if !search {
		t.Error("tool search not enabled")
	}
	h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_LIST_MODELS", Settings: h.spec.Settings})
	result = h.wait(core.EvToolCompleted).Tool
	if result == nil || result.Name != "mcp__lumi__thread_models" || result.Status != "ok" ||
		!strings.Contains(result.Output, "sonnet") || !strings.Contains(result.Output, "efforts") {
		t.Fatalf("models: %+v", result)
	}
	h.finish()
	if !gotModels.Load() {
		t.Fatal("missing model catalog in Messages request")
	}
}

func TestClaudeIdleResume(t *testing.T) {
	h := setup(t)
	const model = "claude-opus-5-5"
	h.spec.Settings.Model = "opus"
	h.spec.Env = append(h.spec.Env, "ANTHROPIC_DEFAULT_OPUS_MODEL="+model, "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME=opus")
	var continued atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "LUMI_FIRST_IDLE") && strings.Contains(body, "LUMI_SECOND_IDLE") {
			continued.Store(true)
		}
	}
	r := adaptertest.StartWithIdleUnload(t, h.adapter, h.spec, "LUMI_FIRST_IDLE", time.Second)
	checkVersion := func() {
		t.Helper()
		thread, _, _ := r.Lookup(r.ID)
		if thread.Settings.Model != "opus" || thread.Effective.Model != model {
			t.Fatalf("choice %q, effective %q", thread.Settings.Model, thread.Effective.Model)
		}
	}
	first := r.Idle(1).(*session)
	checkVersion()
	second := r.ResumeAfterIdle(first, "LUMI_SECOND_IDLE").(*session)
	checkVersion()
	if second.spec.NativeID != first.NativeID() || !continued.Load() {
		t.Fatal("Claude did not resume the original Messages history")
	}
}

func TestClaudeBackground(t *testing.T) {
	h := setup(t)
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_BACKGROUND_TEST"})
	e := h.wait(core.EvRequest, core.EvToolCompleted)
	if e.Request != nil {
		if e.Request.Tool != "Bash" || !strings.Contains(e.Request.Detail, "sleep 6") {
			t.Fatal("unexpected request", e.Request)
		}
		if err := h.Resolve(t.Context(), e.Request.ID, core.Resolution{Allow: true}); err != nil {
			t.Fatal(err)
		}
		e = h.wait(core.EvToolCompleted)
	}
	if e.Tool.Status != "ok" {
		t.Fatal(e.Tool)
	}
	h.finish()
	if !h.Session.(core.BackgroundWork).Busy() {
		t.Fatal("background shell not reported")
	}
	if start := h.wait(core.EvTurnStarted); start.Origin != core.OriginSelf {
		t.Fatal(start)
	}
	h.finish()
	if h.Session.(core.BackgroundWork).Busy() {
		t.Fatal("stale background work")
	}
}

func TestClaudeDelegatedAsk(t *testing.T) {
	h := setup(t)
	h.spec.Instance.Args = append(h.spec.Instance.Args, "--permission-mode", "acceptEdits")
	adaptertest.CheckDelegatedAsk(t, h.adapter, h.spec)
}

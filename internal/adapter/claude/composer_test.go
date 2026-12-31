package claude

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestEnvironment(t *testing.T) {
	const key = "CLAUDE_CODE_ENTRYPOINT"
	for _, test := range []struct {
		label, want string
		explicit    bool
	}{
		{"", "lumi", false}, {"cli", "lumi", false}, {"claude-desktop", "lumi", false}, {"mcp", "lumi", false}, {"local-agent", "lumi", false},
		{"sdk-ts", "lumi", false}, {"sdk-cli", "lumi", false}, {"custom", "custom", false}, {"sdk-ts", "sdk-ts", true},
	} {
		spec := core.SessionSpec{Env: []string{key + "=" + test.label, "DEBUG=1", "NODE_OPTIONS=test", "CLAUDE_AGENT_SDK_VERSION=test", "ANTHROPIC_BASE_URL=http://127.0.0.1:1"}}
		if test.explicit {
			spec.Instance.Env = map[string]string{key: test.label}
		}
		env, _ := environment(spec)
		if getenv(env, key) != test.want || !slices.Contains(env, "CLAUDE_CODE_ARTIFACT=0") || getenv(env, "NODE_OPTIONS") != "" || getenv(env, "DEBUG") != "" || getenv(env, "CLAUDE_AGENT_SDK_VERSION") != "" || getenv(env, "ANTHROPIC_BASE_URL") == "" {
			t.Fatal(test)
		}
	}
	for _, setting := range []string{"CLAUDE_CODE_DISABLE_ARTIFACT=0", "CLAUDE_CODE_ARTIFACT=1"} {
		env, _ := environment(core.SessionSpec{Env: []string{setting}})
		if !slices.Contains(env, setting) || slices.Contains(env, "CLAUDE_CODE_ARTIFACT=0") {
			t.Fatal(setting)
		}
	}
}

func TestConfigDir(t *testing.T) {
	cwd := t.TempDir()
	for _, tc := range []struct {
		env  []string
		want string
	}{
		{[]string{"CLAUDE_CONFIG_DIR=old", "CLAUDE_CONFIG_DIR=custom", "HOME=other"}, "custom"},
		{[]string{"HOME=home"}, filepath.Join("home", ".claude")},
		{[]string{"USERPROFILE=profile"}, filepath.Join("profile", ".claude")},
	} {
		cmd, err := command(core.SessionSpec{Env: tc.env, Cwd: cwd}, "id")
		if err != nil {
			t.Fatal(err)
		}
		if got := getenv(cmd.Environ(), "CLAUDE_CONFIG_DIR"); got != filepath.Join(cwd, tc.want) {
			t.Fatal(got)
		}
	}
}

func TestInputBlocks(t *testing.T) {
	s := &session{}
	v, err := s.content(core.Input{Parts: []core.Part{
		{Kind: core.PartText, Text: "See "}, {Kind: core.PartFile, Path: "/two words"}, {Kind: core.PartDirectory, Path: "/dir"},
		{Kind: core.PartThread, ID: "thr_x"}, {Kind: core.PartTool, Server: "a.b", Name: "search"},
	}})
	if err != nil || v != `See "/two words" /dir thr_x mcp__a_b__search` {
		t.Fatal(v, err)
	}
	if _, err := s.content(core.Input{Parts: []core.Part{{Kind: core.PartImage, Path: "missing.png"}}}); err == nil {
		t.Fatal("missing image accepted")
	}
}

func TestReceipts(t *testing.T) {
	s := &session{spec: core.SessionSpec{StateDir: t.TempDir()}, projects: t.TempDir()}
	s.id.Store("id")
	dir := filepath.Join(s.projects, "work")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	id := core.NewMessageID()
	second := core.NewMessageID()
	if err := s.record("sent", []core.MessageID{id, second}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "id.jsonl")
	for _, tc := range []struct {
		data string
		want bool
	}{
		{`{"type":"queue-operation","commandUuid":"sent","operation":"enqueue"}`, false},
		{`{"type":"assistant","uuid":"sent"}`, false},
		{`{"type":"user","uuid":"sent"}`, true},
		{`{"type":"attachment","attachment":{"type":"queued_command","source_uuid":"sent"}}`, true},
	} {
		if err := os.WriteFile(path, []byte(tc.data), 0600); err != nil {
			t.Fatal(err)
		}
		for _, marker := range []core.MessageID{id, second} {
			if got, err := s.Contains(context.Background(), marker); err != nil || got != tc.want {
				t.Fatal(tc, got, err)
			}
		}
	}
}

func TestPartialReceipt(t *testing.T) {
	s := &session{spec: core.SessionSpec{StateDir: t.TempDir()}, projects: t.TempDir()}
	s.id.Store("id")
	dir := filepath.Join(s.projects, "work")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "id.jsonl"), []byte(`{"type":"user","uuid":"two"}`), 0600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.spec.StateDir, "inputs.jsonl")
	good := `{"uuid":"one","markers":["a"]}` + "\n"
	for _, tail := range []string{`{"uuid":"two","markers":["b"]}`, strings.Repeat("x", 5000)} {
		if err := os.WriteFile(path, []byte(good+tail), 0600); err != nil {
			t.Fatal(err)
		}
		if found, err := s.Contains(t.Context(), "b"); err != nil || found {
			t.Fatal(found, err)
		}
		if err := trimReceipts(s.spec.StateDir); err != nil {
			t.Fatal(err)
		}
		if err := s.record("three", []core.MessageID{"c"}); err != nil {
			t.Fatal(err)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != good+`{"uuid":"three","markers":["c"]}`+"\n" {
			t.Fatal(string(data), err)
		}
	}
	if err := os.WriteFile(path, []byte("bad\n"+good), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Contains(t.Context(), "a"); err == nil {
		t.Fatal("ignored a corrupt complete record")
	}
}

func TestStreamAndTools(t *testing.T) {
	s := &session{events: make(chan core.Event, 10), tools: map[string]core.ToolCall{}}
	feed := func(line string) {
		var msg packet
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			t.Fatal(err)
		}
		s.handle(msg)
	}
	feed(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}}`)
	for _, text := range []string{"好", "!"} {
		feed(`{"type":"stream_event","uuid":"e","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"` + text + `"}}}`)
	}
	if start := <-s.events; start.Origin != core.OriginSelf {
		t.Fatal(start)
	}
	if a, b := <-s.events, <-s.events; a.Offset != 0 || b.Offset != 3 || a.ItemID != "m" || b.ItemID != "m" {
		t.Fatal(a, b)
	}
	feed(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":"Bash","input":{"command":"echo\nok"}}]}}`)
	feed(`{"type":"user","parent_tool_use_id":"agent","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"child"}]}}`)
	feed(`{"type":"stream_event","parent_tool_use_id":"agent","event":{"delta":{"type":"text_delta","text":"child"}}}`)
	feed(`{"type":"assistant","parent_tool_use_id":"agent","message":{"content":[{"type":"text","text":"child"}]}}`)
	if len(s.events) != 1 || s.last != "" {
		t.Fatal("child changed the main stream")
	}
	feed(`{"type":"system","subtype":"permission_denied","message":"declined"}`)
	feed(`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"` + strings.Repeat("好", 1500) + `"}]}}`)
	if a, b := <-s.events, <-s.events; a.Tool.Title != "Bash: echo ok" || a.Tool.Status != "" || b.Tool.Status != "ok" || len(b.Tool.Output) != 4500 {
		t.Fatal(a, b)
	}
}

func TestMissingBackgroundTaskNotification(t *testing.T) {
	for _, early := range []bool{true, false} {
		s := &session{events: make(chan core.Event, 16), nativePath: "test"}
		snapshot := func(tasks string) {
			var m packet
			if err := json.Unmarshal([]byte(`{"type":"system","subtype":"background_tasks_changed","tasks":`+tasks+`}`), &m); err != nil {
				t.Fatal(err)
			}
			s.handle(m)
		}
		live := `[{"task_id":"background"},{"task_id":"shell"}]`
		if early {
			snapshot(live)
		}
		for _, id := range []string{"background", "foreground"} {
			s.handle(packet{Type: "system", Subtype: "task_started", TaskID: id, TaskType: "local_agent"})
		}
		if !early {
			snapshot(live)
		}
		snapshot(`[{"task_id":"shell"}]`)
		if s.agents["background"] != nil || s.agents["foreground"] == nil || !s.Busy() {
			t.Fatal("incorrect background reconciliation")
		}
		snapshot("[]")
		if s.Busy() {
			t.Fatal("stale activity")
		}
		s.handle(packet{Type: "system", Subtype: "task_notification", TaskID: "background", Status: "completed"})
		close(s.events)
		ends := 0
		for e := range s.events {
			if e.Kind == core.EvTurnCompleted {
				ends++
				if e.Agent.ID != "background" || e.Outcome != core.OutcomeInterrupted {
					t.Fatal(e)
				}
			}
		}
		if ends != 1 {
			t.Fatal(ends)
		}
	}
}

func TestSummaryPatchAndLastRequest(t *testing.T) {
	s := &session{events: make(chan core.Event, 14), tools: map[string]core.ToolCall{}, turn: "turn"}
	feed := func(input string) {
		var m packet
		if err := json.Unmarshal([]byte(input), &m); err != nil {
			t.Fatal(err)
		}
		s.handle(m)
	}
	feed(`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m"}}}`)
	feed(`{"type":"stream_event","event":{"delta":{"type":"thinking_delta","thinking":" \n"}}}`)
	feed(`{"type":"assistant","message":{"id":"empty","content":[{"type":"thinking","thinking":"  ","signature":"private"}]}}`)
	feed(`{"type":"stream_event","event":{"delta":{"type":"thinking_delta","thinking":"界"}}}`)
	feed(`{"type":"stream_event","event":{"delta":{"type":"thinking_delta","thinking":"面"}}}`)
	feed(`{"type":"assistant","message":{"id":"m","content":[{"type":"redacted_thinking","data":"private"},{"type":"thinking","thinking":"界面","signature":"private"}]}}`)
	feed(`{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"答复"}}}`)
	if a, b, c, d := <-s.events, <-s.events, <-s.events, <-s.events; a.Kind != core.EvReasoningDelta || a.Offset != 0 || b.Offset != 3 || c.Kind != core.EvReasoning || c.Text != "界面" || c.ItemID != b.ItemID || d.ItemID == a.ItemID || d.Offset != 0 {
		t.Fatal(a, b, c, d)
	}
	feed(`{"type":"assistant","message":{"id":"m","model":"test","content":[{"type":"tool_use","id":"e","name":"Edit","input":{"file_path":"sample"}}],"usage":{"input_tokens":7,"cache_creation_input_tokens":3,"cache_read_input_tokens":90,"output_tokens":1}}}`)
	feed(`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"e","content":"ok"}]},"tool_use_result":{"filePath":"sample","originalFile":"not copied","structuredPatch":[{"oldStart":8,"newStart":8,"oldLines":1,"newLines":1,"lines":["-before","+after"]}]}}`)
	<-s.events
	patch := (<-s.events).Tool.Changes
	if len(patch) != 1 || patch[0].Added != 1 || patch[0].Removed != 1 || patch[0].Diff != "@@ -8,1 +8,1 @@\n-before\n+after\n" {
		t.Fatal(patch)
	}
	feed(`{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":42}}}`)
	feed(`{"type":"result","subtype":"success","usage":{"input_tokens":23000},"modelUsage":{"test":{"contextWindow":1200}}}`)
	<-s.events
	u := (<-s.events).Usage
	if u.ContextTokens != 142 || u.ContextWindow != 1200 || u.Last.Input != 100 || u.Last.Cached != 90 || *u.Last.CacheWrite != 3 || u.Last.Reasoning != nil {
		t.Fatal(u)
	}
	feed(`{"type":"assistant","uuid":"b","message":{"id":"m2","model":"other","usage":{"input_tokens":15,"output_tokens":5}}}`)
	feed(`{"type":"result","subtype":"success"}`)
	<-s.events // turn.started
	<-s.events // turn.completed
	u = (<-s.events).Usage
	if u.ContextTokens != 20 || u.ContextWindow != 0 || u.Last.Input != 15 || u.Last.CacheWrite != nil {
		t.Fatal(u)
	}
	var zero tokens
	if err := json.Unmarshal([]byte(`{"cache_creation_input_tokens":0}`), &zero); err != nil || zero.breakdown().CacheWrite == nil {
		t.Fatalf("explicit cache write: %+v, %v", zero, err)
	}
}

func TestVersionedModelsAndConfiguredEffort(t *testing.T) {
	var inv inventory
	if err := json.Unmarshal([]byte(`{"models":[
        {"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)"},
        {"value":"opus","resolvedModel":"claude-opus-5-5","supportedEffortLevels":["medium","high"]},
        {"value":"sonnet","resolvedModel":"claude-sonnet-5-5","supportedEffortLevels":["low","medium"]}
    ]}`), &inv); err != nil {
		t.Fatal(err)
	}
	got := inv.models(core.Settings{Model: "claude-opus-5-5", Effort: "high"})
	if len(got) != 2 || got[0].Resolved != "claude-opus-5-5" || got[0].Name != "opus" || !got[0].Default || got[0].DefaultEffort != "high" || got[1].Default || got[1].DefaultEffort != "" {
		t.Fatal(got)
	}
}

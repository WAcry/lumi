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
		env := environment(spec)
		if getenv(env, key) != test.want || !slices.Contains(env, "CLAUDE_CODE_ARTIFACT=0") || getenv(env, "NODE_OPTIONS") != "" || getenv(env, "DEBUG") != "" || getenv(env, "CLAUDE_AGENT_SDK_VERSION") != "" || getenv(env, "ANTHROPIC_BASE_URL") == "" {
			t.Fatal(test)
		}
	}
	for _, setting := range []string{"CLAUDE_CODE_DISABLE_ARTIFACT=0", "CLAUDE_CODE_ARTIFACT=1"} {
		env := environment(core.SessionSpec{Env: []string{setting}})
		if !slices.Contains(env, setting) || slices.Contains(env, "CLAUDE_CODE_ARTIFACT=0") {
			t.Fatal(setting)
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
	if a, b := <-s.events, <-s.events; a.Tool.Title != "Bash: echo ok" || a.Tool.Status != "" || b.Tool.Status != "ok" || len(b.Tool.Output) != 4095 {
		t.Fatal(a, b)
	}
}

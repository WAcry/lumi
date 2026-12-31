package mcp

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/loopback"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestScopedTools(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	home := t.TempDir()
	t.Setenv("LUMI_HOME", home)
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	check(err)
	defer db.Close()
	a := &fake.Adapter{}
	b, err := bus.Open(db, bus.Config{Default: "fake", Instances: map[string]core.Instance{"fake": {Harness: fake.Harness}}, Open: func(ctx context.Context, t bus.Thread) (core.Session, func(), error) {
		s, err := a.Open(ctx, core.SessionSpec{Thread: t.ID})
		return s, nil, err
	}})
	check(err)
	defer b.Close()
	root, err := b.Create(bus.User, bus.Spawn{Task: "one"}, "")
	check(err)
	other, err := b.Create(bus.User, bus.Spawn{Task: "two"}, "")
	check(err)
	ln, err := loopback.Listen()
	check(err)
	defer ln.Close()
	url, remove := ln.Mount(Handler(b, root))
	client := sdk.NewClient(&sdk.Implementation{Name: "test", Version: "1"}, nil)
	ctx := t.Context()
	session, err := client.Connect(ctx, &sdk.StreamableClientTransport{Endpoint: url, DisableStandaloneSSE: true}, nil)
	check(err)
	defer session.Close()
	tools, err := session.ListTools(ctx, nil)
	check(err)
	if got := session.InitializeResult().Instructions; got != "" {
		t.Errorf("unexpected MCP instructions: %q", got)
	}
	if len(tools.Tools) != 6 {
		t.Fatal(tools)
	}
	fields := map[string][]string{
		"thread_spawn":  {"task", "harness", "model", "effort", "cwd", "name"},
		"thread_send":   {"to", "message", "needs_reply", "steer", "reply_to"},
		"thread_read":   {"thread", "before", "limit", "include_tools"},
		"thread_stop":   {"thread", "reason"},
		"thread_answer": {"request", "answers"},
		"thread_list":   {},
	}
	for _, tool := range tools.Tools {
		schema := tool.InputSchema.(map[string]any)
		props, _ := schema["properties"].(map[string]any)
		names, ok := fields[tool.Name]
		if !ok || tool.Description == "" || len(props) != len(names) {
			t.Errorf("unexpected tool %s: %v", tool.Name, props)
		}
		for _, name := range names {
			if props[name] == nil {
				t.Errorf("missing %s.%s", tool.Name, name)
			}
		}
	}
	call := func(name string, args map[string]any, fail bool) string {
		res, err := session.CallTool(ctx, &sdk.CallToolParams{Name: name, Arguments: args})
		check(err)
		text := res.Content[0].(*sdk.TextContent).Text
		if res.IsError != fail {
			t.Fatal(name, text)
		}
		return text
	}
	call("thread_read", map[string]any{"thread": other}, false)
	call("thread_read", map[string]any{"thread": "missing"}, true)
	call("thread_read", map[string]any{"thread": other, "mode": "new"}, true)
	call("thread_answer", map[string]any{"request": "missing", "answers": []string{"ok"}}, true)
	text := call("thread_spawn", map[string]any{"task": "work"}, false)
	child := core.ThreadRef.FindString(text)
	if !strings.Contains(text, wake) {
		t.Fatal(text)
	}
	for i := 1; i <= 4; i++ {
		text = call("thread_list", map[string]any{}, false)
		if !strings.Contains(text, child) || !strings.Contains(text, ": your child, fake") || strings.Contains(text, string(other)) || strings.Contains(text, "this exact call several times") {
			t.Fatal(text)
		}
	}
	call("thread_send", map[string]any{"to": child, "message": "follow up"}, false)
	call("thread_stop", map[string]any{"thread": child}, false)
	remove()
	res, err := http.Get(url)
	check(err)
	res.Body.Close()
	if res.StatusCode != 404 {
		t.Fatal(res.Status)
	}

	// An empty caller must not see all root threads as its children.
	unknownURL, unmount := ln.Mount(Handler(b, ""))
	defer unmount()
	unknown, err := client.Connect(ctx, &sdk.StreamableClientTransport{Endpoint: unknownURL, DisableStandaloneSSE: true}, nil)
	check(err)
	defer unknown.Close()
	list, err := unknown.CallTool(ctx, &sdk.CallToolParams{Name: "thread_list"})
	check(err)
	if got := list.Content[0].(*sdk.TextContent).Text; list.IsError || got != "No related threads yet." {
		t.Fatal(got)
	}
}

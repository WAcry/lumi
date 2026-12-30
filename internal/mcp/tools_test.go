package mcp

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/adapter/codex"
	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/loopback"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestInstructionsFitDeferredNamespace(t *testing.T) {
	if strings.ContainsAny(Instructions, "\r\n") || utf8.RuneCountInString(Instructions) > 250 {
		t.Fatal("Codex would truncate the namespace description")
	}
}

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
	url, remove := ln.Mount(Handler(b, root, ServerInstructions(codex.New(home))))
	client := sdk.NewClient(&sdk.Implementation{Name: "test", Version: "1"}, nil)
	ctx := t.Context()
	session, err := client.Connect(ctx, &sdk.StreamableClientTransport{Endpoint: url, DisableStandaloneSSE: true}, nil)
	check(err)
	defer session.Close()
	tools, err := session.ListTools(ctx, nil)
	check(err)
	if len(tools.Tools) != 5 || session.InitializeResult().Instructions != Instructions {
		t.Fatal(tools)
	}
	rules := map[string]string{
		"thread_spawn": "Give code that must change together to one thread.",
		"thread_send":  "Send verified facts and the causes of failures",
		"thread_read":  "never call this in a loop to wait",
	}
	for _, tool := range tools.Tools {
		if rule, ok := rules[tool.Name]; ok && !strings.Contains(tool.Description, rule) {
			t.Errorf("missing %s guidance: %q", tool.Name, tool.Description)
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
	call("thread_read", map[string]any{"thread": other}, true)
	text := call("thread_spawn", map[string]any{"task": "work"}, false)
	child := core.ThreadRef.FindString(text)
	if !strings.Contains(text, wake) {
		t.Fatal(text)
	}
	for i := 1; i <= 4; i++ {
		text = call("thread_list", map[string]any{}, false)
		if !strings.Contains(text, child) || strings.Contains(text, string(other)) || strings.Contains(text, "Repeated") != (i == 4) {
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
}

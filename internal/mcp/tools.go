// Package mcp exposes just the five thread tools, scoped to one caller.
package mcp

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

const Instructions = `<lumi-message> comes from another thread or Lumi, never the user. After delegating or asking, end your turn. Results wake you. Don't wait or poll. Your final text automatically answers assigned tasks. Report changed assumptions promptly. Do short lookups yourself. Forward verified facts and failure reasons, not entire plans.`
const wake = "Results wake you. If done, end your turn. Don't wait or poll."

type caller struct {
	mu    sync.Mutex
	last  string
	count int
}

func tool[T any](s *sdk.Server, c *caller, name, desc string, run func(T) (string, error)) {
	sdk.AddTool(s, &sdk.Tool{Name: name, Description: desc}, func(_ context.Context, _ *sdk.CallToolRequest, a T) (*sdk.CallToolResult, any, error) {
		key := name + string(ledger.JSON(a))
		c.mu.Lock()
		if key != c.last {
			c.count = 0
			c.last = key
		}
		c.count++
		repeated := c.count >= 4
		c.mu.Unlock()
		text, err := run(a)
		if err != nil {
			text = err.Error()
		}
		if repeated {
			text += "\nRepeated call. Avoid polling or duplicate work."
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: text}}, IsError: err != nil}, nil, nil
	})
}

type read struct {
	Thread core.ThreadID `json:"thread"`
	Mode   string        `json:"mode,omitempty"`
	Item   string        `json:"item,omitempty"`
}
type stop struct {
	Thread core.ThreadID `json:"thread"`
	Reason string        `json:"reason,omitempty"`
}

func Handler(b *bus.Bus, id core.ThreadID) http.Handler {
	s := sdk.NewServer(&sdk.Implementation{Name: "lumi", Version: "0.1.0"}, &sdk.ServerOptions{Instructions: Instructions})
	c := new(caller)
	tool(s, c, "thread_spawn", "Delegate a task. Harness: claude, codex or instance id. Wake: each (default) or all this turn.", func(a bus.Spawn) (string, error) {
		child, err := b.Create(id, a, "")
		return string(child) + "\n" + wake, err
	})
	tool(s, c, "thread_send", "Message a thread. Set reply_to to answer a request. Urgent steers the current turn.", func(a bus.Send) (string, error) {
		mid, err := b.Send(id, a, "")
		text := string(mid) + " stored"
		if a.NeedsReply {
			text += "\n" + wake
		}
		return text, err
	})
	tool(s, c, "thread_read", "Read new text and tool titles (default), status, last, or item by id.", func(a read) (string, error) {
		return b.Read(id, a.Thread, a.Mode, a.Item)
	})
	tool(s, c, "thread_list", "List threads you can contact.", func(struct{}) (string, error) {
		var out strings.Builder
		for _, t := range b.List(id) {
			fmt.Fprintf(&out, "%s %s %s %s %s\n", t.ID, t.Name, t.Harness, t.Model, t.Status)
		}
		if out.Len() == 0 {
			return "No contacts.", nil
		}
		return out.String(), nil
	})
	tool(s, c, "thread_stop", "Stop a descendant and its subtree.", func(a stop) (string, error) {
		return "Stopped.", b.Stop(id, a.Thread, a.Reason, "")
	})
	return sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return s }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}

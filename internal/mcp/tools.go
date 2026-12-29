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

// Instructions is Lumi's standing guidance, given to every thread. Keep it
// short: every thread pays for it in every request.
const Instructions = `You are one thread in Lumi, which connects agent threads running in Claude Code and Codex. Text inside <lumi-message> comes from another thread or from Lumi, not from the user.

- thread_spawn and thread_send return at once. Results and replies arrive as new messages that wake you. After delegating or asking, if you have nothing else to do, end your turn. Never sleep, poll, or call thread_read in a loop to wait.
- If another thread gave you a task, the final message of your turn is sent back to it automatically, so make that message the complete report. To ask that thread something first, use thread_send with needs_reply and end your turn.
- Report anything that changes the premise of your task as soon as you find it.
- Do quick lookups yourself; spawn threads for substantial, independent work. Give code that must change together to one thread.
- When passing findings between threads, send verified facts and the causes of failures, not whole plans.
- Mentioning a thread id (thr_...) in a message lets the recipient contact that thread.`

const wake = "Its result will wake you. If you have nothing else to do, end your turn now. Do not wait or poll."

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
	Thread core.ThreadID `json:"thread" jsonschema:"Thread id (thr_...)."`
	Mode   string        `json:"mode,omitempty" jsonschema:"new (default): text and tool titles since your last read. status: one line. last: its last message. item: one item in full."`
	Item   string        `json:"item,omitempty" jsonschema:"Item id, for mode=item."`
}
type stop struct {
	Thread core.ThreadID `json:"thread" jsonschema:"Thread id (thr_...)."`
	Reason string        `json:"reason,omitempty"`
}

func Handler(b *bus.Bus, id core.ThreadID) http.Handler {
	s := sdk.NewServer(&sdk.Implementation{Name: "lumi", Version: "0.1.0"}, &sdk.ServerOptions{Instructions: Instructions})
	c := new(caller)
	tool(s, c, "thread_spawn", "Start a new agent thread on a task. It runs in parallel, in its own Claude Code or Codex session, and returns its id at once.", func(a bus.Spawn) (string, error) {
		child, err := b.Create(id, a, "")
		return "Started " + string(child) + ". " + wake, err
	})
	tool(s, c, "thread_send", "Send a message to a thread you can reach. It is delivered when that thread is idle, unless urgent.", func(a bus.Send) (string, error) {
		mid, err := b.Send(id, a, "")
		text := "Sent " + string(mid) + "."
		if a.NeedsReply {
			text += " The reply will wake you. If you have nothing else to do, end your turn now. Do not wait or poll."
		}
		return text, err
	})
	tool(s, c, "thread_read", "Read another thread's progress without disturbing it.", func(a read) (string, error) {
		return b.Read(id, a.Thread, a.Mode, a.Item)
	})
	tool(s, c, "thread_list", "List the threads you can reach: your parent, your children, and threads shared with you.", func(struct{}) (string, error) {
		var out strings.Builder
		for _, t := range b.List(id) {
			fmt.Fprintf(&out, "%s %s %s %s %s\n", t.ID, t.Name, t.Harness, t.Model, t.Status)
		}
		if out.Len() == 0 {
			return "No contacts.", nil
		}
		return out.String(), nil
	})
	tool(s, c, "thread_stop", "Stop a thread you started, and every thread it started.", func(a stop) (string, error) {
		return "Stopped.", b.Stop(id, a.Thread, a.Reason, "")
	})
	return sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return s }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}

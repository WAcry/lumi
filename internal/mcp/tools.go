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

// Instructions is the only Lumi text a thread carries from the start. Tools
// load lazily and carry their own usage rules, so this says what Lumi is,
// how to read Lumi messages and which tools to look for. Keep it
// harness-neutral.
const Instructions = `You are one thread in Lumi, a workspace where several agent threads work for the user in parallel. Each thread is its own agent session, possibly with a different agent or model, and threads can hand off work and message each other. Text inside <lumi-message> tags comes from another thread or from Lumi itself, not from the user. When substantial work can proceed independently, you can start a parallel thread or message a thread you can reach with the lumi tools: thread_spawn, thread_send, thread_read, thread_list and thread_stop.`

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
	s := sdk.NewServer(&sdk.Implementation{Name: "lumi", Version: "0.1.0"}, nil)
	c := new(caller)
	tool(s, c, "thread_spawn", "Start a new agent thread on a task. It runs in parallel in its own agent session and returns its id at once. Its result arrives later as a message that wakes you. Spawn for substantial, independent work; do quick lookups yourself. Give code that must change together to one thread.", func(a bus.Spawn) (string, error) {
		child, err := b.Create(id, a, "")
		return "Started " + string(child) + ". " + wake, err
	})
	tool(s, c, "thread_send", "Send a message to a thread you can reach. It is delivered when that thread is idle, unless urgent. Send verified facts and the causes of failures, not whole plans. Mentioning a thread id (thr_...) lets the recipient contact that thread.", func(a bus.Send) (string, error) {
		mid, err := b.Send(id, a, "")
		text := "Sent " + string(mid) + "."
		if a.NeedsReply {
			text += " The reply will wake you. If you have nothing else to do, end your turn now. Do not wait or poll."
		}
		return text, err
	})
	tool(s, c, "thread_read", "Read another thread's progress without disturbing it. Results and replies wake you on their own, so never call this in a loop to wait.", func(a read) (string, error) {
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

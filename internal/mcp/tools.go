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

const wake = "Its final report will arrive as a message and wake you. If you have nothing else to do, end your turn now; do not wait, sleep or poll for it."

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
			text += "\nYou have made this exact call several times. If you are waiting for a result or a reply, end your turn instead; it will wake you."
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: text}}, IsError: err != nil}, nil, nil
	})
}

type read struct {
	Thread core.ThreadID `json:"thread" jsonschema:"Thread id (thr_...)."`
	Mode   string        `json:"mode,omitempty" jsonschema:"What to read. new (default): its messages and tool call titles since your last read. status: a one-line status. last: its latest message in full. item: one item as Lumi recorded it; long tool output keeps only its end."`
	Item   string        `json:"item,omitempty" jsonschema:"Item id shown in brackets in an earlier read, for mode=item."`
}
type stop struct {
	Thread core.ThreadID `json:"thread" jsonschema:"Thread id (thr_...)."`
	Reason string        `json:"reason,omitempty" jsonschema:"Why you are stopping it. Shown in that thread."`
}

func Handler(b *bus.Bus, id core.ThreadID) http.Handler {
	s := sdk.NewServer(&sdk.Implementation{Name: "lumi", Version: "0.1.0"}, nil)
	c := new(caller)
	tool(s, c, "thread_spawn", "Start a new agent thread to work on a task in parallel. It runs in its own session and does not see your conversation. This call returns the thread's id immediately; when the thread finishes, its final report arrives as a <lumi-message> and wakes you if your turn has ended. Delegate substantial work that can proceed independently, and do quick lookups yourself. Give changes that must land together to a single thread.", func(a bus.Spawn) (string, error) {
		child, err := b.Create(id, a, "")
		return "Started " + string(child) + ". " + wake, err
	})
	tool(s, c, "thread_send", "Send a message to a thread you can reach: your parent, your children, or a thread shared with you. If the recipient is in the middle of a turn, the message waits until that turn ends, unless it is urgent. Share verified facts, findings and the causes of failures rather than whole plans. Mentioning the id (thr_...) of a thread you can reach lets the recipient contact that thread too.", func(a bus.Send) (string, error) {
		mid, err := b.Send(id, a, "")
		text := "Sent " + string(mid) + "."
		if a.NeedsReply {
			text += " The answer will arrive as a message and wake you. If you have nothing else to do, end your turn now; do not wait, sleep or poll for it."
		}
		return text, err
	})
	tool(s, c, "thread_read", "Check another thread's progress without interrupting it, or read its output in more detail. Results and replies arrive on their own, so don't call this to wait for them; end your turn instead.", func(a read) (string, error) {
		return b.Read(id, a.Thread, a.Mode, a.Item)
	})
	tool(s, c, "thread_list", "List the threads you can reach (your parent, your children and threads shared with you) with each one's status.", func(struct{}) (string, error) {
		const empty = "There are no threads you can reach yet."
		self, _, err := b.Lookup(id)
		if err != nil {
			return empty, nil
		}
		var out strings.Builder
		for _, t := range b.List(id) {
			out.WriteString(string(t.ID))
			if t.Name != "" {
				out.WriteString(" (" + t.Name + ")")
			}
			relation := "shared with you"
			if t.Parent == id {
				relation = "your child"
			} else if t.ID == self.Parent {
				relation = "your parent"
			}
			fmt.Fprintf(&out, ": %s, %s, %s\n", relation, strings.TrimSpace(string(t.Harness)+" "+t.Model), t.Status)
		}
		if out.Len() == 0 {
			return empty, nil
		}
		return out.String(), nil
	})
	tool(s, c, "thread_stop", "Stop a thread you started, or any thread below it, together with every thread it started. Their unfinished work is abandoned.", func(a stop) (string, error) {
		return "Stopped.", b.Stop(id, a.Thread, a.Reason, "")
	})
	return sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return s }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}

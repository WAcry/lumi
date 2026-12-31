// Package mcp exposes the thread tools, scoped to one caller.
package mcp

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// Instructions is the only Lumi text a thread carries from the start. Tools
// load lazily and carry their own usage rules, so this says what Lumi is,
// how to read Lumi messages and which tools to look for. Keep it
// harness-neutral.
const Instructions = `You are one thread in Lumi. The user can open and talk to any thread. Messages in <lumi-message> tags come from another thread or from Lumi. Use the lumi tools (thread_spawn, thread_models, thread_send, thread_read, thread_list, thread_stop, thread_answer) for work across agents or models, or to give the user a separate thread to follow. For private subtasks, use built-in subagents if available. On assignments, Lumi forwards your questions to the requester. When waiting for a reply or an async answer, end your turn. Lumi will wake you. Do not sleep or poll.`

const wake = "To wait, end your turn now. Lumi will start your next turn with the reply."

func tool[T any](s *sdk.Server, name, desc string, run func(context.Context, T) (string, error)) {
	sdk.AddTool(s, &sdk.Tool{Name: name, Description: desc}, func(ctx context.Context, _ *sdk.CallToolRequest, a T) (*sdk.CallToolResult, any, error) {
		text, err := run(ctx, a)
		if err != nil {
			text = err.Error()
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: text}}, IsError: err != nil}, nil, nil
	})
}

type answer struct {
	Request string   `json:"request" jsonschema:"Request id from the question."`
	Answers []string `json:"answers" jsonschema:"One answer per question, in order. Use an option label or free text. Separate multiple choices with commas."`
}

type stop struct {
	Thread core.ThreadID `json:"thread" jsonschema:"Thread id (thr_...)."`
	Reason string        `json:"reason,omitempty" jsonschema:"Why you are stopping it. Shown in that thread."`
}

func Handler(b *bus.Bus, id core.ThreadID) http.Handler {
	s := sdk.NewServer(&sdk.Implementation{Name: "lumi", Version: "0.1.0"}, nil)
	sdk.AddTool(s, &sdk.Tool{
		Name:        "thread_models",
		Description: "List agent instances, enabled models, reasoning efforts and defaults for thread_spawn. Use the returned harness and model IDs. Omit effort if none are listed.",
		Annotations: &sdk.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, _ *sdk.CallToolRequest, q bus.ModelQuery) (*sdk.CallToolResult, bus.ModelCatalog, error) {
		catalog, err := b.Models(ctx, id, q)
		// Both clients read structuredContent. The SDK's automatic text
		// fallback would put the entire catalog in Code Mode twice.
		return &sdk.CallToolResult{Content: []sdk.Content{}}, catalog, err
	})
	tool(s, "thread_spawn", "Start a separate agent session, optionally with a different agent or model. It sees only the task you send, so include the context it needs. Its questions and reply will wake you.", func(_ context.Context, a bus.Spawn) (string, error) {
		child, err := b.Create(id, a, "")
		return "Started " + string(child) + ". " + wake, err
	})
	tool(s, "thread_send", "Send a message to another thread. Set needs_reply for a new assignment. Use reply_to for the requested result. Messages queue until the turn ends unless you set steer.", func(_ context.Context, a bus.Send) (string, error) {
		mid, err := b.Send(id, a, "")
		text := "Sent " + string(mid) + "."
		if a.NeedsReply {
			text += " " + wake
		}
		return text, err
	})
	tool(s, "thread_answer", "Answer a question from another thread. Ask the user first if you need their decision.", func(ctx context.Context, a answer) (string, error) {
		return "Answered. Incoming messages will wake you after your turn.", b.Answer(ctx, id, a.Request, a.Answers)
	})
	tool(s, "thread_read", "Read recent turns, including messages, tool summaries, decisions and pre-fork history. If context is missing, follow the continuation at the end of the page. Includes the native session path when available.", func(_ context.Context, a bus.Read) (string, error) {
		return b.Read(a)
	})
	tool(s, "thread_list", "List your parent, children, threads the user linked and threads that have messaged you, with their status.", func(context.Context, struct{}) (string, error) {
		const empty = "No related threads yet."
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
			relation := "contact"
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
	tool(s, "thread_stop", "Stop a descendant thread and all its descendants.", func(_ context.Context, a stop) (string, error) {
		return "Stopped.", b.Stop(id, a.Thread, a.Reason, "")
	})
	return sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return s }, &sdk.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
}

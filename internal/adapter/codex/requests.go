package codex

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

const (
	commandApproval = "item/commandExecution/requestApproval"
	fileApproval    = "item/fileChange/requestApproval"
	permissions     = "item/permissions/requestApproval"
	userInput       = "item/tool/requestUserInput"
	elicitation     = "mcpServer/elicitation/request"
)

type request struct {
	method, id                                   string
	wireID                                       json.RawMessage
	ThreadID, TurnID, ItemID                     string
	Command, Permissions, NetworkApprovalContext json.RawMessage
	ProposedNetworkPolicyAmendments              []json.RawMessage
	AvailableDecisions                           []any
	Reason, Cwd, GrantRoot                       string
	Questions                                    []struct {
		ID, Header, Question string
		IsSecret             bool
		Options              []core.Option
	}
	ServerName, Message, URL string
	RequestedSchema          json.RawMessage
	// Legacy approvals.
	ConversationID, CallID string
	FileChanges            json.RawMessage
}

func (i *instance) handleRequest(msg packet) {
	r := &request{wireID: msg.ID, method: msg.Method}
	if err := json.Unmarshal(msg.Params, r); err != nil {
		_ = i.proc.send(object{"id": msg.ID, "error": object{"code": -32602, "message": err.Error()}})
		return
	}
	if r.ThreadID == "" {
		r.ThreadID, r.ItemID = r.ConversationID, r.CallID
	}
	s := i.owner(r.ThreadID, "")
	q := r.prompt()
	if s == nil || q == nil {
		_ = i.proc.send(object{"id": msg.ID, "error": object{"code": -32601, "message": "unsupported request: " + msg.Method}})
		return
	}
	if s.autoApprove(r) {
		if err := i.proc.send(object{"id": msg.ID, "result": r.reply(core.Resolution{Allow: true})}); err == nil {
			return
		}
	}
	// The server can reuse JSON-RPC ids after a restart. A stale answer
	// from a client must never approve a different action.
	r.id = "codex-" + rand.Text()
	q.ID = r.id
	s.requests[string(msg.ID)] = r
	s.emit(core.Event{Kind: core.EvRequest, TurnID: r.TurnID, ItemID: r.ItemID, Request: q})
}

// The user's Full setting applies to individual actions in this turn.
// Session grants, managed network policy and account consent stay separate.
func (s *session) autoApprove(r *request) bool {
	if s.spec.Settings.Permission != core.PermissionFull || s.effective.Permission != core.PermissionFull ||
		r.ThreadID != s.NativeID() || r.TurnID == "" || r.TurnID != s.currentTurn() {
		return false
	}
	switch r.method {
	case commandApproval:
		return (len(r.NetworkApprovalContext) == 0 || string(r.NetworkApprovalContext) == "null") &&
			len(r.ProposedNetworkPolicyAmendments) == 0 &&
			(r.AvailableDecisions == nil || slices.Contains(r.AvailableDecisions, "accept"))
	case fileApproval:
		return r.GrantRoot == ""
	default:
		return false
	}
}

// The title travels with every page. Keep original text in the detail
// even when a command or an MCP prompt exceeds a whole protocol frame.
func approvalTitle(text string) string {
	if len(text) > 240 {
		return oneLine(strings.ToValidUTF8(text[:240], "")) + "…"
	}
	return oneLine(text)
}

func (r *request) prompt() *core.Request {
	q := &core.Request{Kind: core.RequestPermission, Detail: r.Reason}
	switch r.method {
	case commandApproval, "execCommandApproval":
		var command string
		if r.method == "execCommandApproval" {
			var argv []string
			_ = json.Unmarshal(r.Command, &argv)
			command = strings.Join(argv, " ")
		} else {
			_ = json.Unmarshal(r.Command, &command)
		}
		if command == "" {
			command = string(r.NetworkApprovalContext)
		}
		q.Tool, q.Title = "commandExecution", "Shell: "+approvalTitle(command)
		q.Detail = command
		if context := strings.TrimSpace(r.Reason + "\n" + r.Cwd); context != "" {
			q.Detail = context + "\n" + command
		}
	case fileApproval, "applyPatchApproval":
		q.Tool, q.Title = "fileChange", "Allow file changes"
		q.Detail = strings.TrimSpace(strings.Join([]string{r.Reason, r.GrantRoot, string(r.FileChanges)}, "\n"))
	case permissions:
		q.Tool, q.Title = "request_permissions", "Allow additional permissions"
		q.Detail = strings.TrimSpace(r.Reason + "\n" + string(r.Permissions))
	case userInput:
		q.Kind, q.Tool, q.Title = core.RequestQuestion, "request_user_input", "Codex has a question"
		for _, question := range r.Questions {
			q.Questions = append(q.Questions, core.Question{
				ID: question.ID, Header: question.Header, Text: question.Question, Options: question.Options, Secret: question.IsSecret,
			})
		}
	case elicitation:
		q.Tool, q.Title = r.ServerName, approvalTitle(r.Message)
		q.Detail = strings.TrimSpace(r.URL + "\n" + string(r.RequestedSchema))
		if q.Title != r.Message {
			q.Detail = r.Message + "\n" + q.Detail
		}
	default:
		return nil
	}
	return q
}

func (r *request) reply(answer core.Resolution) object {
	decision := "decline"
	if answer.Allow {
		decision = "accept"
	}
	switch r.method {
	case userInput:
		answers := object{}
		for _, question := range r.Questions {
			if a, ok := answer.Answers[question.ID]; ok {
				// The native RPC only has a list of answer strings, with
				// no separate attribution field.
				if answer.Attribution != "" {
					a += "\n[" + answer.Attribution + "]"
				}
				answers[question.ID] = object{"answers": []string{a}}
			}
		}
		return object{"answers": answers}
	case permissions:
		var granted any = object{}
		if answer.Allow {
			granted = r.Permissions
		}
		return object{"permissions": granted, "scope": "turn"}
	case elicitation:
		var content any
		if answer.Allow && r.URL == "" {
			content = object{}
			if answer.Answers != nil {
				content = answer.Answers
			}
		}
		return object{"action": decision, "content": content, "_meta": nil}
	case "applyPatchApproval", "execCommandApproval":
		if answer.Allow {
			return object{"decision": "approved"}
		}
		return object{"decision": object{"denied": object{"rejection": answer.Message}}}
	default:
		// v2 only accepts a decision, with no free-text rejection reason.
		return object{"decision": decision}
	}
}

func (s *session) Resolve(ctx context.Context, requestID string, answer core.Resolution) error {
	return s.do(ctx, func(p *process) error {
		for key, r := range s.requests {
			if r.id != requestID {
				continue
			}
			if err := p.send(object{"id": r.wireID, "result": r.reply(answer)}); err != nil {
				return err
			}
			s.resolved(key, &answer)
			return nil
		}
		return fmt.Errorf("unknown codex request %q", requestID)
	})
}

func (s *session) resolved(key string, answer *core.Resolution) {
	if r := s.requests[key]; r != nil {
		delete(s.requests, key)
		s.emit(core.Event{Kind: core.EvRequestResolved, TurnID: r.TurnID, ItemID: r.ItemID,
			Request: &core.Request{ID: r.id}, Resolution: answer})
	}
}

// Async questions arrive as completed agent messages. They own no server
// request; the native client identifies each field by [tool, item, index].
func (it item) asyncQuestion() *core.Request {
	if it.Delivery != "async" || len(it.Questions) == 0 {
		return nil
	}
	q := &core.Request{ID: "codex-async-" + rand.Text(), Kind: core.RequestQuestion, Tool: "request_user_input_async", Title: "Codex has a question", Async: true}
	for i, field := range it.Questions {
		id, _ := json.Marshal([]any{q.Tool, it.ID, i})
		question := core.Question{ID: string(id), Text: field.Title, Secret: field.IsSecret}
		for _, option := range field.Options {
			question.Options = append(question.Options, core.Option{Label: option})
		}
		q.Questions = append(q.Questions, question)
	}
	return q
}

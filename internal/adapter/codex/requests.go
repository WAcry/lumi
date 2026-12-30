package codex

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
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
	Reason, Cwd, GrantRoot                       string
	Questions                                    []struct {
		ID, Header, Question string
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
	s := i.sessions[r.ThreadID]
	q := r.prompt()
	if s == nil || q == nil {
		_ = i.proc.send(object{"id": msg.ID, "error": object{"code": -32601, "message": "unsupported request: " + msg.Method}})
		return
	}
	// The server can reuse JSON-RPC ids after a restart. A stale answer
	// from a client must never approve a different action.
	r.id = "codex-" + rand.Text()
	q.ID = r.id
	s.beginTurn(item{})
	s.requests[string(msg.ID)] = r
	s.emit(core.Event{Kind: core.EvRequest, TurnID: r.TurnID, ItemID: r.ItemID, Request: q})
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
		q.Tool, q.Title = "commandExecution", "Shell: "+oneLine(command)
		q.Detail = strings.TrimSpace(strings.Join([]string{r.Reason, r.Cwd, command}, "\n"))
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
				ID: question.ID, Header: question.Header, Text: question.Question, Options: question.Options,
			})
		}
	case elicitation:
		q.Tool, q.Title = r.ServerName, oneLine(r.Message)
		q.Detail = strings.TrimSpace(r.URL + "\n" + string(r.RequestedSchema))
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

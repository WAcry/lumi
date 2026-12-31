package claude

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"strconv"

	"github.com/WAcry/lumi/internal/core"
)

type approval struct {
	request         core.Request
	toolID, agentID string
	input           json.RawMessage
}

func (s *session) request(m packet) {
	r := m.Request
	if r.Subtype != "can_use_tool" {
		s.proc.WriteJSON(object{"type": "control_response", "response": object{"request_id": m.RequestID, "subtype": "error", "error": "Unsupported request: " + r.Subtype}})
		return
	}
	q := core.Request{ID: m.RequestID, Kind: core.RequestPermission, Title: title(r.Tool, r.Input), Tool: r.Tool, Detail: string(r.Input)}
	if r.Tool == "AskUserQuestion" {
		var args struct {
			Questions []struct {
				Header, Question string
				Options          []core.Option
				MultiSelect      bool
			}
		}
		json.Unmarshal(r.Input, &args)
		q.Kind = core.RequestQuestion
		q.Title = "Question"
		for i, question := range args.Questions {
			q.Questions = append(q.Questions, core.Question{ID: strconv.Itoa(i), Text: question.Question, Header: question.Header, Options: question.Options, Multi: question.MultiSelect})
		}
	}
	s.requests[q.ID] = &approval{q, r.ToolID, r.AgentID, r.Input}
	s.emit(core.Event{Kind: core.EvRequest, TurnID: s.turn, ItemID: r.ToolID, Request: &q})
}

func (s *session) Resolve(ctx context.Context, id string, r core.Resolution) error {
	return s.do(ctx, func() error {
		a := s.requests[id]
		if a == nil {
			return errors.New("request not pending")
		}
		result := object{"behavior": "allow", "updatedInput": a.input}
		if a.request.Kind == core.RequestQuestion && r.Answers != nil {
			// The SDK indexes answers by the full question text, not the UI ID.
			answers := map[string]string{}
			for _, q := range a.request.Questions {
				answers[q.Text] = r.Answers[q.ID]
			}
			var input map[string]json.RawMessage
			if err := json.Unmarshal(a.input, &input); err != nil {
				return err
			}
			input["answers"], _ = json.Marshal(answers)
			// Preserve the selected labels and identify the actual responder
			// in the native question tool's per-answer notes.
			if r.Attribution != "" {
				annotations := object{}
				for _, q := range a.request.Questions {
					annotations[q.Text] = object{"notes": r.Attribution}
				}
				input["annotations"], _ = json.Marshal(annotations)
			}
			result["updatedInput"] = input
		} else if !r.Allow {
			result = object{"behavior": "deny", "message": cmp.Or(r.Message, "Declined by the user.")}
			if call, ok := s.tools[a.toolID]; ok && a.agentID == "" {
				call.Status = "denied"
				s.tools[a.toolID] = call
			}
		}
		if err := s.proc.WriteJSON(object{"type": "control_response", "response": object{"subtype": "success", "request_id": id, "response": result}}); err != nil {
			return err
		}
		s.resolved(id, &r)
		return nil
	})
}

func (s *session) resolved(id string, r *core.Resolution) {
	a := s.requests[id]
	if a == nil {
		return
	}
	delete(s.requests, id)
	s.emit(core.Event{Kind: core.EvRequestResolved, TurnID: s.turn, ItemID: a.toolID, Request: &a.request, Resolution: r})
}

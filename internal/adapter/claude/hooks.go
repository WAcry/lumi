package claude

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/WAcry/lumi/internal/core"
)

func hookSettings(url string) []byte {
	hooks := map[string]any{}
	for _, event := range []string{"PermissionRequest", "PreToolUse", "Interrupt", "Stop", "StopFailure", "Notification", "PreCompact", "PostCompact"} {
		timeout := 10
		if event == "PermissionRequest" || event == "PreToolUse" {
			timeout = 86400
		}
		group := map[string]any{"hooks": []any{map[string]any{"type": "http", "url": url, "timeout": timeout}}}
		if event == "PreToolUse" {
			group["matcher"] = "^AskUserQuestion$"
		}
		hooks[event] = []any{group}
	}
	data, _ := json.Marshal(map[string]any{"hooks": hooks})
	return data
}

type hookInput struct {
	Event           string            `json:"hook_event_name"`
	Agent           string            `json:"agent_id"`
	Tool            string            `json:"tool_name"`
	Input           json.RawMessage   `json:"tool_input"`
	Summary         string            `json:"compact_summary"`
	Details         string            `json:"error_details"`
	BackgroundTasks []json.RawMessage `json:"background_tasks"`
	SessionCrons    []json.RawMessage `json:"session_crons"`
	Message, Error  string
}

type request struct {
	kind   core.RequestKind
	bypass bool
	answer chan core.Resolution
	// A trust dialog can disappear while answerTrust holds the terminal
	// write lock. It must not acquire the session lock in that order.
	resolution atomic.Pointer[core.Resolution]
}

// The model receives a permission denial as a tool error, with no other
// indication that a person refused it.
const declined = "The user declined this tool call in Lumi."

func (s *session) ask(r core.Request) *request {
	q := &request{kind: r.Kind, answer: make(chan core.Resolution, 1)}
	s.requests[r.ID] = q
	s.emit(core.Event{Kind: core.EvRequest, TurnID: s.turn, Request: &r})
	return q
}

func (s *session) resolve(id string) {
	if q := s.requests[id]; q != nil {
		delete(s.requests, id)
		close(q.answer)
		s.emit(core.Event{Kind: core.EvRequestResolved, TurnID: s.turn,
			Request: &core.Request{ID: id, Kind: q.kind}, Resolution: q.resolution.Load()})
	}
}

func (s *session) Resolve(ctx context.Context, id string, r core.Resolution) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	q := s.requests[id]
	if q == nil {
		s.mu.Unlock()
		return errors.New("unknown or resolved Claude Code request")
	}
	if q.kind == core.RequestTrust {
		done := s.processDone
		s.mu.Unlock()
		err := s.answerTrust(ctx, q, r, done)
		if err != nil {
			q.resolution.Store(nil)
		}
		return err
	}
	q.resolution.Store(&r)
	q.answer <- r
	s.resolve(id)
	s.mu.Unlock()
	return nil
}

func (s *session) hook(w http.ResponseWriter, r *http.Request) {
	var h hookInput
	if err := json.NewDecoder(r.Body).Decode(&h); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if h.Event == "PermissionRequest" || h.Event == "PreToolUse" {
		if response := s.approve(r.Context(), h); response != nil {
			json.NewEncoder(w).Encode(map[string]any{"hookSpecificOutput": response})
			return
		}
	} else if h.Agent == "" {
		s.mu.Lock()
		switch h.Event {
		case "Stop":
			// Stop is a snapshot of the whole main session, independent of
			// which tool started the task. Never overwrite it from a subagent.
			busy := len(h.BackgroundTasks) != 0 || len(h.SessionCrons) != 0
			if s.background.Swap(busy) || busy {
				s.emit(core.Event{Kind: core.EvBackground})
			}
		case "Interrupt":
			if s.turn != "" {
				s.interrupted = true
			}
		case "StopFailure":
			if s.turn != "" {
				s.failure = cmp.Or(h.Details, h.Error)
			}
		case "Notification":
			s.emit(core.Event{Kind: core.EvNotice, Text: h.Message})
		case "PreCompact":
			s.emit(core.Event{Kind: core.EvNotice, Text: "Compacting conversation"})
		case "PostCompact":
			s.emit(core.Event{Kind: core.EvCompacted, Text: h.Summary})
		}
		s.mu.Unlock()
	}
	w.Write([]byte("{}"))
}

func (s *session) approve(ctx context.Context, h hookInput) map[string]any {
	req := core.Request{ID: rand.Text(), Kind: core.RequestPermission, Tool: h.Tool, Title: h.Tool, Detail: string(h.Input)}
	if h.Event == "PreToolUse" {
		if h.Tool != "AskUserQuestion" {
			return nil
		}
		req.Kind = core.RequestQuestion
		var in struct {
			Questions []struct {
				Header, Question string
				Options          []core.Option
				MultiSelect      bool
			}
		}
		if json.Unmarshal(h.Input, &in) != nil || len(in.Questions) == 0 {
			return nil
		}
		for i, q := range in.Questions {
			req.Questions = append(req.Questions, core.Question{ID: strconv.Itoa(i), Header: q.Header, Text: q.Question, Options: q.Options, Multi: q.MultiSelect})
		}
		req.Title = req.Questions[0].Text
	} else {
		var in struct {
			Command  string
			FilePath string `json:"file_path"`
		}
		json.Unmarshal(h.Input, &in)
		if detail := cmp.Or(in.Command, in.FilePath); detail != "" {
			req.Title += ": " + strings.SplitN(detail, "\n", 2)[0]
		}
	}
	s.mu.Lock()
	if s.exited || s.closing {
		s.mu.Unlock()
		return nil
	}
	q := s.ask(req)
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		// The hook was withdrawn or timed out.
		s.mu.Lock()
		s.resolve(req.ID)
		s.mu.Unlock()
		return nil
	case r, ok := <-q.answer:
		if !ok {
			return nil
		}
		out := map[string]any{"hookEventName": h.Event}
		if req.Kind == core.RequestQuestion {
			var input map[string]any
			json.Unmarshal(h.Input, &input)
			// AskUserQuestion requires unique texts and keys answers by them.
			answers := map[string]string{}
			for _, question := range req.Questions {
				if a, ok := r.Answers[question.ID]; ok {
					answers[question.Text] = a
				}
			}
			input["answers"] = answers
			out["permissionDecision"] = "allow"
			out["updatedInput"] = input
		} else {
			decision := map[string]string{"behavior": "allow"}
			if !r.Allow {
				decision["behavior"] = "deny"
				decision["message"] = strings.TrimSpace(declined + " " + r.Message)
			}
			out["decision"] = decision
		}
		return out
	}
}

package claude

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type call struct {
	ID      string         `json:"id"`
	Args    map[string]any `json:"args,omitempty"`
	Marker  core.MessageID `json:"marker,omitempty"`
	input   core.Input
	pasting bool
	result  chan modEvent
}

func (s *session) poll(w http.ResponseWriter, r *http.Request) {
	select {
	case cmd := <-s.commands:
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(cmd)
	case <-time.After(20 * time.Second):
		w.WriteHeader(http.StatusNoContent)
	case <-s.done:
	case <-r.Context().Done():
	}
}

func (s *session) Submit(ctx context.Context, in core.Input) error {
	args := map[string]any{"text": in.Text}
	if in.Origin == core.OriginUser {
		args["asUser"] = true
	}
	if in.Steer {
		args["wait"] = false
	}
	_, err := s.send(ctx, &call{Args: args, input: in})
	return err
}

func (s *session) Contains(ctx context.Context, marker core.MessageID) (bool, error) {
	if marker == "" {
		return false, errors.New("empty marker")
	}
	return s.send(ctx, &call{Marker: marker})
}

func (s *session) send(ctx context.Context, c *call) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	c.ID = rand.Text()
	c.result = make(chan modEvent, 1)
	s.mu.Lock()
	if s.exited || s.closing {
		s.mu.Unlock()
		return false, errClosed
	}
	if c.Args != nil && !c.input.Steer {
		busy := s.turn != "" || s.nextOrigin != "" || s.state == core.StateBusy
		for _, other := range s.calls {
			busy = busy || other.Args != nil
		}
		if busy {
			s.mu.Unlock()
			return false, core.ErrBusy
		}
	}
	s.calls[c.ID] = c
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.calls, c.ID)
		s.mu.Unlock()
	}()
	select {
	case s.commands <- c:
	case <-s.done:
		return false, errClosed
	case <-ctx.Done():
		return false, ctx.Err()
	case <-time.After(10 * time.Second):
		return false, errors.New("Claude Code mod is not polling")
	}
	// A steer can wait behind a long-running tool or approval.
	var timeout <-chan time.Time
	if !c.input.Steer {
		timeout = time.After(30 * time.Second)
	}
	for {
		select {
		case <-s.done:
			return false, errClosed
		case <-ctx.Done():
			return false, ctx.Err()
		case <-timeout:
			return false, errors.New("Claude Code did not confirm input")
		case r := <-c.result:
			if r.Paste && c.input.Origin == core.OriginUser {
				if err := s.paste(c.input.Text); err != nil {
					return false, err
				}
				timeout = time.After(5 * time.Second)
				continue
			}
			if r.Error != "" {
				return false, fmt.Errorf("Claude Code: %s", r.Error)
			}
			return r.Found, nil
		}
	}
}

func (s *session) paste(text string) error {
	if strings.ContainsRune(text, 27) {
		return errors.New("cannot paste escape characters")
	}
	s.term.writeMu.Lock()
	defer s.term.writeMu.Unlock()
	_, err := s.term.write([]byte("\x1b[200~" + text + "\x1b[201~"))
	if err != nil {
		return err
	}
	// Enter sent in the same input burst can be treated as pasted text.
	time.Sleep(200 * time.Millisecond)
	_, err = s.term.write([]byte("\r"))
	return err
}

type modEvent struct {
	Kind, ID, Turn, Item, Text  string
	Tool, Status, Reason, Error string
	Source, Plugin              string
	Found, Paste                bool
	Context                     struct{ Tokens, Window int64 }
	Expires                     int64
	RateLimits                  []struct {
		Kind        string
		PercentUsed float64
		ResetsAt    *time.Time
	}
}

func (e modEvent) usage() *core.Usage {
	u := &core.Usage{ContextTokens: e.Context.Tokens, ContextWindow: e.Context.Window}
	if e.Expires != 0 {
		t := time.UnixMilli(e.Expires)
		u.CacheExpiresAt = &t
	}
	for _, l := range e.RateLimits {
		name := l.Kind
		switch name {
		case "five_hour":
			name = "5h"
		case "seven_day":
			name = "7d"
		}
		u.Limits = append(u.Limits, core.RateLimit{Name: name, UsedPct: l.PercentUsed, ResetsAt: l.ResetsAt})
	}
	return u
}

func (s *session) event(w http.ResponseWriter, r *http.Request) {
	var e modEvent
	if err := json.NewDecoder(r.Body).Decode(&e); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.exited {
		s.handle(e)
	}
	w.WriteHeader(http.StatusNoContent)
}

// session.append resolves after storage. UserPromptSubmit alone is too
// early: another hook can still block the submission.
func (s *session) input(e modEvent) {
	typed := e.Source == "composer" || e.Source == "bridge"
	if !typed && (e.Source != "plugin" || e.Plugin != "lumi") {
		return
	}
	for id, c := range s.calls {
		if c.Args == nil || c.pasting != typed || !strings.Contains(e.Text, strings.TrimSpace(c.input.Text)) {
			continue
		}
		s.recordInput(c.input)
		delete(s.calls, id)
		c.result <- modEvent{}
		return
	}
	if typed {
		s.recordInput(core.Input{Text: e.Text, Origin: core.OriginUser})
	}
}

func (s *session) recordInput(in core.Input) {
	if s.turn == "" {
		s.nextOrigin = in.Origin
	}
	s.emit(core.Event{Kind: core.EvInput, TurnID: s.turn, Origin: in.Origin, Text: in.Text, Markers: in.Markers})
}

func (s *session) handle(e modEvent) {
	switch e.Kind {
	case "notice":
		s.emit(core.Event{Kind: core.EvNotice, Text: e.Text})
	case "ready":
		if e.ID != s.id {
			s.emit(core.Event{Kind: core.EvNotice, Text: "Claude Code opened a different session"})
			go s.proc.Kill()
			return
		}
		s.ready = true
		s.clearTrust()
		s.emit(core.Event{Kind: core.EvReady})
	case "state":
		state := core.State(e.Status)
		if e.Status == "waiting" {
			state = core.StateBlocked
		}
		if s.state == core.StateBlocked && state != core.StateBlocked {
			// A decision made in the terminal can leave the HTTP hook
			// connected even though Claude has dismissed the prompt.
			for id, q := range s.requests {
				if q.kind == core.RequestPermission {
					s.resolve(id)
				}
			}
		}
		s.emit(core.Event{Kind: core.EvState, State: state})
		if s.state == core.StateBlocked && state == core.StateIdle {
			s.emit(core.Event{Kind: core.EvReady})
		}
		s.state = state
	case "result":
		if c := s.calls[e.ID]; c != nil {
			if e.Paste {
				c.pasting = true
			} else {
				delete(s.calls, e.ID)
				if c.Args != nil && e.Error == "" {
					s.recordInput(c.input)
				}
			}
			c.result <- e
		}
	case "input":
		s.input(e)
	case "start":
		s.turn = e.Turn
		origin := s.nextOrigin
		if origin == "" {
			origin = core.OriginSelf
		}
		s.nextOrigin = ""
		s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: e.Turn, Origin: origin})
	case "delta":
		s.emit(core.Event{Kind: core.EvTextDelta, TurnID: e.Turn, ItemID: e.Item, Text: e.Text, Offset: s.offset})
		s.offset += len(e.Text)
	case "message":
		s.emit(core.Event{Kind: core.EvMessage, TurnID: e.Turn, ItemID: e.Item, Text: e.Text})
		s.offset = 0
	case "tool", "toolEnd":
		tool := &core.ToolCall{Name: e.Tool, Title: e.Tool, Status: e.Status}
		kind := core.EvToolStarted
		if e.Kind == "toolEnd" {
			kind = core.EvToolCompleted
			tool.Output = e.Text
			if e.Status == "error" && strings.HasPrefix(e.Text, declined) {
				tool.Status = "denied"
			}
		} else if e.Text != "" {
			tool.Title += ": " + e.Text
		}
		s.emit(core.Event{Kind: kind, TurnID: s.turn, ItemID: e.Item, Tool: tool})
	case "complete":
		s.complete(e)
	case "usage":
		s.emit(core.Event{Kind: core.EvUsage, TurnID: e.Turn, Usage: e.usage()})
	}
}

func (s *session) complete(e modEvent) {
	out := core.Event{Kind: core.EvTurnCompleted, TurnID: e.Turn, Outcome: core.OutcomeDone, Text: e.Text}
	switch {
	case s.interrupted || e.Reason == "aborted":
		out.Outcome = core.OutcomeInterrupted
	case s.failure != "" || e.Reason == "error" || e.Reason == "refusal":
		out.Outcome = core.OutcomeFailed
		out.Error = cmp.Or(s.failure, e.Error, e.Text, e.Reason)
	}
	s.turn = ""
	s.state = core.StateIdle
	s.offset = 0
	s.failure = ""
	s.interrupted = false
	for id := range s.requests {
		s.resolve(id)
	}
	s.emit(out)
}

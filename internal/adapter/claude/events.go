package claude

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

type packet struct {
	Type, Subtype, UUID, State string
	SessionID                  string `json:"session_id"`
	Parent                     string `json:"parent_tool_use_id"`
	CommandID                  string `json:"command_uuid"`
	RequestID                  string `json:"request_id"`
	Request                    struct {
		Subtype string
		Tool    string `json:"tool_name"`
		ToolID  string `json:"tool_use_id"`
		AgentID string `json:"agent_id"`
		Input   json.RawMessage
	}
	Response struct {
		ID             string `json:"request_id"`
		Subtype, Error string
		Response       json.RawMessage
	}
	Version  string   `json:"claude_code_version"`
	Excluded []string `json:"terminal_slash_commands"`
	Tasks    []struct {
		ID string `json:"task_id"`
	}
	TaskID               string `json:"task_id"`
	TaskType             string `json:"task_type"`
	ToolUseID            string `json:"tool_use_id"`
	AgentID              string `json:"agent_id"`
	Status               string
	Description, Summary string
	Event                struct {
		Type    string
		Message struct{ ID string }
		Delta   struct{ Type, Text string }
		Usage   tokens
	}
	Rate struct {
		RateLimitType string
		Utilization   *float64
		ResetsAt      int64
	} `json:"rate_limit_info"`
	IsReplay bool
	// User and assistant messages are objects. Other messages, such
	// as system/permission_denied, can carry a plain string here.
	Message    json.RawMessage
	IsError    bool `json:"is_error"`
	Result     string
	Errors     []string
	Usage      tokens
	ModelUsage map[string]struct{ ContextWindow int64 }
	UserIDs    []string `json:"user_message_uuids"`
}

type tokens struct {
	Input   int64 `json:"input_tokens"`
	Created int64 `json:"cache_creation_input_tokens"`
	Cached  int64 `json:"cache_read_input_tokens"`
	Output  int64 `json:"output_tokens"`
}

func (u tokens) total() int64 { return u.Input + u.Created + u.Cached + u.Output }

type block struct {
	Type, Text, ID, Name string
	Input, Content       json.RawMessage
	ToolID               string `json:"tool_use_id"`
	IsError              bool   `json:"is_error"`
}

type message struct {
	ID, Model string
	Content   []block
	Usage     tokens
}

func (s *session) begin(id string, origin core.Origin) {
	if s.turn != "" {
		return
	}
	s.turn = id
	s.emit(core.Event{Kind: core.EvTurnStarted, TurnID: s.turn, Origin: origin})
}

func (s *session) confirm(id string) {
	sub := s.pending[id]
	if sub == nil {
		return
	}
	delete(s.pending, id)
	s.emit(core.Event{Kind: core.EvInput, TurnID: cmp.Or(s.turn, id), Origin: sub.Origin, Text: sub.Text, Markers: sub.Markers})
	s.begin(id, sub.Origin)
	sub.ack <- nil
}

func (s *session) unread(id string) {
	if sub := s.pending[id]; sub != nil {
		delete(s.pending, id)
		sub.ack <- fmt.Errorf("%w: input cancelled before Claude Code read it", core.ErrRejected)
	}
}

func (s *session) handle(m packet) {
	if m.Parent != "" && (m.Type == "user" || m.Type == "assistant" || m.Type == "stream_event") {
		s.agentMessage(m)
		return
	}
	switch m.Type {
	case "rate_limit_event":
		if m.Rate.Utilization != nil {
			name := m.Rate.RateLimitType
			switch name {
			case "five_hour":
				name = "5h"
			case "seven_day":
				name = "7d"
			}
			limit := core.RateLimit{Name: name, UsedPct: *m.Rate.Utilization * 100}
			if m.Rate.ResetsAt > 0 {
				at := time.Unix(m.Rate.ResetsAt, 0)
				limit.ResetsAt = &at
			}
			s.usage.Limits = []core.RateLimit{limit}
			u := s.usage
			s.emit(core.Event{Kind: core.EvUsage, TurnID: s.turn, Usage: &u})
		}
	case "control_request":
		s.request(m)
	case "control_cancel_request":
		s.resolved(m.RequestID, nil)
	case "command_lifecycle":
		if m.State == "cancelled" {
			s.unread(m.CommandID)
		}
		if m.State == "completed" {
			if sub := s.pending[m.CommandID]; sub != nil {
				delete(s.pending, m.CommandID)
				sub.ack <- fmt.Errorf("claude completed input %s without acknowledging it", m.CommandID)
			}
		}
	case "system":
		switch m.Subtype {
		case "init":
			s.adapter.remember(m.Version, m.Excluded)
			if m.SessionID != "" && m.SessionID != s.NativeID() {
				s.id.Store(m.SessionID)
				s.emit(core.Event{Kind: core.EvReady})
			}
		case "compact_boundary":
			s.emit(core.Event{Kind: core.EvCompacted, TurnID: s.turn})
		case "background_tasks_changed":
			// The CLI publishes the full live set, including jobs that disappear
			// without a matching task_notification.
			s.reconcileAgents(m)
			s.background.Store(len(m.Tasks) > 0)
			s.emit(core.Event{Kind: core.EvBackground})
		case "task_started", "task_progress", "task_notification", "task_updated":
			s.agentTask(m)
			s.emit(core.Event{Kind: core.EvBackground})
		}
	case "user":
		if m.IsReplay {
			s.confirm(m.UUID)
			return
		}
		var msg message
		json.Unmarshal(m.Message, &msg)
		for _, b := range msg.Content {
			if b.Type == "tool_result" {
				s.completed(b)
			}
		}
	case "stream_event":
		if m.Event.Type == "message_start" {
			s.streamID = m.Event.Message.ID
			s.offset = 0
		}
		if m.Event.Type == "message_delta" && m.Event.Usage.Output > 0 {
			s.usage.ContextTokens = s.inputTokens + m.Event.Usage.Output
		}
		if m.Event.Delta.Type == "text_delta" {
			s.begin(m.UUID, core.OriginSelf)
			text := m.Event.Delta.Text
			s.emit(core.Event{Kind: core.EvTextDelta, TurnID: s.turn, ItemID: s.streamID, Text: text, Offset: s.offset})
			s.offset += len(text)
		}
	case "assistant":
		s.lastAssistant = m.UUID
		s.begin(m.UUID, core.OriginSelf)
		var msg message
		json.Unmarshal(m.Message, &msg)
		for _, b := range msg.Content {
			switch b.Type {
			case "text":
				s.last = b.Text
				s.emit(core.Event{Kind: core.EvMessage, TurnID: s.turn, ItemID: msg.ID, Text: b.Text})
			case "tool_use":
				call := core.ToolCall{Name: b.Name, Title: title(b.Name, b.Input)}
				if b.Name == "Agent" || b.Name == "Task" {
					var in struct{ Prompt string }
					if json.Unmarshal(b.Input, &in) == nil && in.Prompt != "" {
						if s.agentPrompts == nil {
							s.agentPrompts = make(map[string]string)
						}
						s.agentPrompts[b.ID] = in.Prompt
					}
				}
				s.tools[b.ID] = call
				s.emit(core.Event{Kind: core.EvToolStarted, TurnID: s.turn, ItemID: b.ID, Tool: &call})
			}
		}
		s.model = msg.Model
		s.inputTokens = msg.Usage.total() - msg.Usage.Output
		s.usage.ContextTokens = msg.Usage.total()
	case "result":
		for _, id := range m.UserIDs {
			s.confirm(id)
		}
		if s.interrupted {
			for id := range s.pending {
				s.unread(id)
			}
		}
		if s.turn == "" && len(s.pending) > 0 {
			// A startup failure may arrive before any echo.
			for id, sub := range s.pending {
				delete(s.pending, id)
				sub.ack <- fmt.Errorf("claude: %s", m.problem())
			}
			return
		}
		s.begin(m.UUID, core.OriginSelf)
		// A background agent may still be waiting for the user.
		for id, a := range s.requests {
			if a.agentID == "" || s.interrupted {
				s.resolved(id, nil)
			}
		}
		e := core.Event{Kind: core.EvTurnCompleted, TurnID: s.turn, Outcome: core.OutcomeDone, Text: cmp.Or(m.Result, s.last), ForkPoint: s.lastAssistant}
		s.lastAssistant = ""
		if s.interrupted {
			e.Outcome = core.OutcomeInterrupted
			e.Text = s.last
		} else if m.IsError || m.Subtype != "success" {
			e.Outcome = core.OutcomeFailed
			e.Error = m.problem()
		}
		s.emit(e)
		// Turn totals include repeated input across tool calls. Use the last
		// API message's footprint and the CLI's model-specific window.
		if m.Usage.total() != 0 {
			if s.inputTokens == 0 {
				s.usage.ContextTokens = m.Usage.total()
			}
			s.usage.ContextWindow = m.ModelUsage[s.model].ContextWindow
			u := s.usage
			s.emit(core.Event{Kind: core.EvUsage, TurnID: s.turn, Usage: &u})
		}
		s.turn, s.last, s.streamID, s.model = "", "", "", ""
		s.interrupted = false
		s.inputTokens = 0
		clear(s.tools)
		clear(s.agentPrompts)
	}
}

func (m packet) problem() string {
	return cmp.Or(strings.Join(m.Errors, "\n"), m.Result, m.Subtype, "no input echo")
}

func title(tool string, input json.RawMessage) string {
	var args struct {
		Command, Description, Pattern, Query, URL string
		File                                      string `json:"file_path"`
	}
	json.Unmarshal(input, &args)
	detail := strings.Join(strings.Fields(cmp.Or(args.Command, args.File, args.Pattern, args.Query, args.URL, args.Description)), " ")
	if detail == "" {
		return tool
	}
	if len(detail) > 240 {
		detail = strings.ToValidUTF8(detail[:240], "") + "…"
	}
	return tool + ": " + detail
}

func (s *session) completed(b block) {
	call, ok := s.tools[b.ToolID]
	if !ok {
		return
	}
	delete(s.tools, b.ToolID)
	s.emit(core.Event{Kind: core.EvToolCompleted, TurnID: s.turn, ItemID: b.ToolID, Tool: completedTool(call, b)})
}

func completedTool(call core.ToolCall, b block) *core.ToolCall {
	if call.Status == "" {
		call.Status = "ok"
		if b.IsError {
			call.Status = "error"
		}
	}
	if json.Unmarshal(b.Content, &call.Output) != nil {
		var parts []struct{ Text string }
		json.Unmarshal(b.Content, &parts)
		var lines []string
		for _, p := range parts {
			if p.Text != "" {
				lines = append(lines, p.Text)
			}
		}
		call.Output = strings.Join(lines, "\n")
	}
	if len(call.Output) > 4096 {
		call.Output = call.Output[len(call.Output)-4096:]
		for !utf8.RuneStart(call.Output[0]) {
			call.Output = call.Output[1:]
		}
	}
	return &call
}

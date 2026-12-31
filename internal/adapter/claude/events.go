package claude

import (
	"cmp"
	"encoding/json"
	"fmt"
	"strings"
	"time"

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
	Tasks []struct {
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
		Delta   struct{ Type, Text, Thinking string }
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
	ToolResult json.RawMessage `json:"tool_use_result"`
	IsError    bool            `json:"is_error"`
	Result     string
	Errors     []string
	Usage      tokens
	ModelUsage map[string]struct{ ContextWindow int64 }
	UserIDs    []string `json:"user_message_uuids"`
}

type tokens struct {
	Input   int64  `json:"input_tokens"`
	Created *int64 `json:"cache_creation_input_tokens"`
	Cached  int64  `json:"cache_read_input_tokens"`
	Output  int64  `json:"output_tokens"`
}

func (u tokens) total() int64 {
	total := u.Input + u.Cached + u.Output
	if u.Created != nil {
		total += *u.Created
	}
	return total
}

func (u tokens) breakdown() *core.Tokens {
	return &core.Tokens{Input: u.total() - u.Output, Cached: u.Cached, CacheWrite: u.Created, Output: u.Output}
}

type block struct {
	Type, Text, ID, Name, Thinking string
	Input, Content                 json.RawMessage
	ToolID                         string `json:"tool_use_id"`
	IsError                        bool   `json:"is_error"`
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
	s.begin(id, sub.Origin)
	s.emit(core.Event{Kind: core.EvInput, TurnID: s.turn, Origin: sub.Origin, Text: sub.Text, Markers: sub.Markers})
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
		switch m.State {
		case "started":
			// The replay can arrive with the first output token. Expose the
			// running turn now so it can be interrupted, but only the replay
			// or a result naming this input can acknowledge delivery.
			if sub := s.pending[m.CommandID]; sub != nil && !sub.Steer {
				s.begin(m.CommandID, sub.Origin)
			}
		case "cancelled":
			s.unread(m.CommandID)
		case "completed":
			if sub := s.pending[m.CommandID]; sub != nil {
				delete(s.pending, m.CommandID)
				sub.ack <- fmt.Errorf("claude completed input %s without acknowledging it", m.CommandID)
			}
		}
	case "system":
		switch m.Subtype {
		case "init":
			if m.SessionID != "" && m.SessionID != s.NativeID() {
				s.id.Store(m.SessionID)
				s.emit(core.Event{Kind: core.EvReady})
			}
		case "compact_boundary":
			s.lastUsage = tokens{}
			s.usage.Last, s.usage.ContextTokens = nil, 0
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
				s.completed(b, m.ToolResult)
			}
		}
	case "stream_event":
		if m.Event.Type == "message_start" {
			s.streamID = m.Event.Message.ID
			s.offset, s.summaryOffset = 0, 0
		}
		if m.Event.Type == "message_delta" && m.Event.Usage.Output > 0 {
			s.lastUsage.Output = m.Event.Usage.Output
		}
		switch m.Event.Delta.Type {
		case "thinking_delta":
			if text := m.Event.Delta.Thinking; text != "" && (s.summaryOffset > 0 || strings.TrimSpace(text) != "") {
				s.begin(m.UUID, core.OriginSelf)
				s.emit(core.Event{Kind: core.EvReasoningDelta, TurnID: s.turn, ItemID: s.streamID + ":summary", Text: text, Offset: s.summaryOffset})
				s.summaryOffset += len(text)
			}
		case "text_delta":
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
			case "thinking":
				if strings.TrimSpace(b.Thinking) != "" {
					s.emit(core.Event{Kind: core.EvReasoning, TurnID: s.turn, ItemID: msg.ID + ":summary", Text: b.Thinking})
				}
				s.summaryOffset = 0
			case "text":
				s.offset = 0
				s.last = b.Text
				s.emit(core.Event{Kind: core.EvMessage, TurnID: s.turn, ItemID: msg.ID, Text: b.Text})
			case "tool_use":
				call := startedTool(b)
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
		if msg.Usage.total() > 0 {
			s.lastUsage = msg.Usage
		}
	case "result":
		for _, id := range m.UserIDs {
			s.confirm(id)
		}
		if s.interrupted {
			for id := range s.pending {
				s.unread(id)
			}
		}
		if len(s.pending) > 0 && (s.turn == "" || s.pending[s.turn] != nil) {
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
		if s.lastUsage.total() > 0 {
			s.usage.ContextTokens = s.lastUsage.total()
			s.usage.Last = s.lastUsage.breakdown()
			s.usage.ContextWindow = m.ModelUsage[s.model].ContextWindow
			u := s.usage
			s.emit(core.Event{Kind: core.EvUsage, TurnID: s.turn, Usage: &u})
		}
		s.turn, s.last, s.streamID, s.model = "", "", "", ""
		s.interrupted = false
		s.lastUsage = tokens{}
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

func startedTool(b block) core.ToolCall {
	c := core.ToolCall{Name: b.Name, Title: title(b.Name, b.Input)}
	if b.Name == "Bash" || b.Name == "PowerShell" {
		var args struct{ Command string }
		if json.Unmarshal(b.Input, &args) == nil {
			c.Command = args.Command
		}
	}
	return *c.Preview()
}

func (s *session) completed(b block, result json.RawMessage) {
	call, ok := s.tools[b.ToolID]
	if !ok {
		return
	}
	delete(s.tools, b.ToolID)
	s.emit(core.Event{Kind: core.EvToolCompleted, TurnID: s.turn, ItemID: b.ToolID, Tool: completedTool(call, b, result)})
}

func completedTool(call core.ToolCall, b block, result json.RawMessage) *core.ToolCall {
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
	switch call.Name {
	case "Edit", "MultiEdit", "Write", "NotebookEdit":
		var edit struct {
			Type, FilePath, Content string
			StructuredPatch         []struct {
				OldStart, OldLines, NewStart, NewLines int
				Lines                                  []string
			}
		}
		if call.Status == "ok" && json.Unmarshal(result, &edit) == nil && edit.FilePath != "" {
			var patch strings.Builder
			for _, h := range edit.StructuredPatch {
				fmt.Fprintf(&patch, "@@ -%d,%d +%d,%d @@\n", h.OldStart, h.OldLines, h.NewStart, h.NewLines)
				for _, line := range h.Lines {
					patch.WriteString(line)
					patch.WriteByte('\n')
				}
			}
			c := core.NewChange(edit.FilePath, "update", "", patch.String())
			if edit.Type == "create" {
				if patch.Len() == 0 {
					c = core.NewChange(edit.FilePath, "add", "", edit.Content)
				} else {
					c.Kind = "add"
				}
			}
			call.Changes = []core.FileChange{c}
		}
	case "Bash", "PowerShell":
		var command struct {
			Stdout, Stderr string
			ExitCode       *int
		}
		if json.Unmarshal(result, &command) == nil {
			call.ExitCode = command.ExitCode
			if call.Output == "" {
				call.Output = strings.TrimSuffix(command.Stdout, "\n")
				if command.Stderr != "" {
					if call.Output != "" {
						call.Output += "\n"
					}
					call.Output += command.Stderr
				}
			}
		}
	}
	return call.Preview()
}

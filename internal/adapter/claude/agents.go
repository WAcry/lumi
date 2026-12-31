package claude

import (
	"encoding/json"
	"strings"

	"github.com/WAcry/lumi/internal/core"
)

// A native task may outlive the parent's result. Tool ids can also be
// reused by different agents, so each transcript owns its own calls.
type agentTranscript struct {
	info     core.Agent
	tools    map[string]core.ToolCall
	answered bool
}

// A full snapshot can precede task_started. Only close tasks that
// appeared in a previous snapshot, since foreground tasks never do.
func (s *session) reconcileAgents(m packet) {
	live := make(map[string]bool, len(m.Tasks))
	for _, task := range m.Tasks {
		if task.ID == "" {
			return
		} // incomplete snapshot
		live[task.ID] = true
	}
	for id := range s.backgroundAgents {
		if a := s.agents[id]; a != nil && !live[id] {
			delete(s.agents, id)
			s.emit(core.Event{Agent: &a.info, Kind: core.EvTurnCompleted, TurnID: id, Outcome: core.OutcomeInterrupted})
		}
	}
	s.backgroundAgents = live
}

func (s *session) agentTask(m packet) {
	if m.TaskID == "" {
		return
	}
	switch m.Subtype {
	case "task_started":
		if m.TaskType != "local_agent" && m.TaskType != "local_workflow" {
			return
		}
		if s.agents == nil {
			s.agents = make(map[string]*agentTranscript)
		}
		info := core.Agent{ID: m.TaskID, Name: m.Description}
		s.agents[m.TaskID] = &agentTranscript{info: info, tools: make(map[string]core.ToolCall)}
		s.emit(core.Event{Agent: &info, Kind: core.EvTurnStarted, TurnID: m.TaskID})
		if task := s.agentPrompts[m.ToolUseID]; task != "" {
			delete(s.agentPrompts, m.ToolUseID)
			s.emit(core.Event{Agent: &info, Kind: core.EvInput, TurnID: m.TaskID, Text: task})
		}
	case "task_notification":
		a := s.agents[m.TaskID]
		if a == nil {
			return
		}
		delete(s.agents, m.TaskID)
		e := core.Event{Agent: &a.info, Kind: core.EvTurnCompleted, TurnID: m.TaskID, Outcome: core.OutcomeDone}
		switch m.Status {
		case "failed":
			e.Outcome, e.Error = core.OutcomeFailed, m.Summary
		case "killed", "stopped", "cancelled":
			e.Outcome = core.OutcomeInterrupted
		}
		if !a.answered && m.Summary != "" {
			s.emit(core.Event{Agent: &a.info, Kind: core.EvNotice, TurnID: m.TaskID, Text: m.Summary})
		}
		s.emit(e)
	}
}

func (s *session) agentMessage(m packet) {
	a := s.agents[m.AgentID]
	if a == nil || m.Type == "stream_event" {
		return
	}
	var msg message
	if json.Unmarshal(m.Message, &msg) != nil {
		return
	}
	info := a.info
	info.Model = msg.Model
	for _, b := range msg.Content {
		e := core.Event{Agent: &info, TurnID: info.ID}
		switch {
		case b.Type == "thinking" && m.Type == "assistant" && strings.TrimSpace(b.Thinking) != "":
			e.Kind, e.ItemID, e.Text = core.EvReasoning, msg.ID+":summary", b.Thinking
		case b.Type == "text" && m.Type == "assistant":
			e.Kind, e.ItemID, e.Text = core.EvMessage, msg.ID, b.Text
			a.answered = true
		case b.Type == "tool_use":
			call := startedTool(b)
			a.tools[b.ID] = call
			e.Kind, e.ItemID, e.Tool = core.EvToolStarted, b.ID, &call
		case b.Type == "tool_result":
			call, ok := a.tools[b.ToolID]
			if !ok {
				continue
			}
			delete(a.tools, b.ToolID)
			e.Kind, e.ItemID, e.Tool = core.EvToolCompleted, b.ToolID, completedTool(call, b, m.ToolResult)
		default:
			continue
		}
		s.emit(e)
	}
}

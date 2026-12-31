package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type agentInput struct {
	sender, text string
}

type sendingInput struct {
	id, sender, text string
	received         bool
}

type childTurn struct {
	id        string // empty until turn/started, retained after completion
	active    bool
	agent     core.Agent
	path      string
	hasTask   bool
	projected []string       // sender completed before the native userMessage
	sending   []sendingInput // V1 sendInput calls still in flight
	pending   []agentInput
}

// V1 emits a tool call on the sender and userMessage on the receiver.
// The latter has no sender id. Remember the call from its start and
// consume each matching echo once, in either completion order.
func (c *childTurn) forward(sender string, it item, done bool) bool {
	if !done {
		if it.ID != "" && it.Prompt != "" {
			c.sending = append(c.sending, sendingInput{id: it.ID, sender: sender, text: it.Prompt})
		}
		return false
	}
	for i, call := range c.sending {
		if call.sender == sender && call.id == it.ID {
			c.sending = slices.Delete(c.sending, i, i+1)
			return !call.received
		}
	}
	return true
}

func (c *childTurn) receive(text string) (sender string, emit bool) {
	c.hasTask = true
	if i := slices.Index(c.projected, text); i >= 0 {
		c.projected = slices.Delete(c.projected, i, i+1)
		return "", false
	}
	for i, call := range c.sending {
		if !call.received && call.text == text {
			c.sending[i].received = true
			return call.sender, true
		}
	}
	return "", true
}

func (c *childTurn) input(s *session, m agentInput) {
	info := c.agent
	s.emit(core.Event{Agent: &info, AgentFrom: m.sender, Kind: core.EvInput, TurnID: c.id, Text: m.text})
	c.projected = append(c.projected, m.text)
}

// A follow-up to an idle agent can precede its next turn/started. Don't
// attach it to the previous turn, or mark queued messages as running work.
func (c *childTurn) accept(s *session, m agentInput, spawn bool) bool {
	if m.text == "" || spawn && c.hasTask {
		return false
	}
	if spawn {
		c.hasTask = true
	}
	if c.id == "" || !spawn && !c.active {
		c.pending = append(c.pending, m)
		return false
	}
	c.input(s, m)
	return true
}

// A native spawn and the child's first turn travel independently. Merge
// late metadata without restarting the child or repeating its first input.
func (s *session) observeChild(parent string, it item, done bool) {
	register := func(id string, spawn, message bool) {
		if id == "" || id == s.NativeID() {
			return
		}
		c, known := s.children[id]
		old := c.agent
		c.agent.ID = id
		if !known {
			c.active = spawn
		}
		if it.AgentPath != "" {
			c.agent.Name = strings.TrimPrefix(it.AgentPath, "/root/")
		}
		if it.Model != "" {
			c.agent.Model = it.Model
		}
		if it.ReasoningEffort != "" {
			c.agent.Effort = it.ReasoningEffort
		}
		var text string
		if spawn && !c.hasTask || message {
			text = it.Prompt
			if text == "" && it.Type == "subAgentActivity" && it.ID != "" {
				if parent == s.NativeID() {
					text = agentPrompt(s.path, it.ID, spawn)
				} else if path := s.children[parent].path; path != "" {
					text = agentPrompt(path, it.ID, spawn)
				} else if done {
					go s.nestedPrompt(parent, id, it.ID, spawn)
				}
			}
		}
		if !c.accept(s, agentInput{parent, text}, spawn) && c.agent != old && (c.id != "" || c.active) {
			info := c.agent
			s.emit(core.Event{Kind: core.EvAgentInfo, Agent: &info})
		}
		s.children[id] = c
		if !known {
			s.childChanged()
		}
	}
	switch it.Type {
	case "subAgentActivity":
		if it.Kind == "interacted" || it.Kind == "started" {
			register(it.AgentThreadID, it.Kind == "started", done && it.Kind == "interacted")
		}
	case "collabAgentToolCall":
		message := it.Tool == "sendInput" || it.Tool == "sendMessage" || it.Tool == "followupTask"
		for _, id := range it.ReceiverThreadIDs {
			if c, ok := s.children[id]; ok && message {
				forward := c.forward(parent, it, done)
				s.children[id] = c
				if !forward {
					continue
				}
			}
			if done && it.Status != "failed" && (it.Tool == "spawnAgent" || it.Tool == "resumeAgent" || message) {
				register(id, it.Tool == "spawnAgent", message)
			}
		}
	}
}

// V2 omits agent messages from both userMessage and subAgentActivity.
// The activity id is the sender's tool call id. Only inspect a bounded
// tail of that sender's own rollout at dispatch.
func agentPrompt(path, id string, spawn bool) string {
	if path == "" || id == "" {
		return ""
	}
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil || !stat.Mode().IsRegular() {
		return ""
	}
	for _, size := range []int64{64 << 10, 1 << 20} {
		offset := max(0, stat.Size()-size)
		buf := make([]byte, stat.Size()-offset)
		if _, err = f.ReadAt(buf, offset); err != nil {
			return ""
		}
		for len(buf) > 0 {
			i := bytes.LastIndexByte(buf, '\n') + 1
			line := buf[i:]
			buf = buf[:max(0, i-1)]
			if !bytes.Contains(line, []byte("function_call")) {
				continue
			}
			var record struct {
				Type    string
				Payload struct {
					Type, Name, Arguments string
					CallID                string `json:"call_id"`
				}
			}
			if json.Unmarshal(line, &record) != nil || record.Type != "response_item" || record.Payload.Type != "function_call" || record.Payload.CallID != id {
				continue
			}
			name := record.Payload.Name
			if spawn && name != "spawn_agent" || !spawn && name != "followup_task" && name != "send_message" {
				return ""
			}
			var args struct{ Message string }
			if json.Unmarshal([]byte(record.Payload.Arguments), &args) == nil {
				return args.Message
			}
		}
		if offset == 0 {
			break
		}
	}
	return ""
}

// Only the owner has a path from thread/start. A nested dispatch needs
// one metadata lookup for its parent. Run it outside packet dispatch.
func (s *session) nestedPrompt(parent, id, call string, spawn bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.do(ctx, func(p *process) error {
		sender, ok := s.children[parent]
		if !ok {
			return nil
		}
		if sender.path == "" {
			var r struct{ Thread struct{ Path string } }
			if err := p.call(ctx, "thread/read", object{"threadId": parent}, &r); err != nil {
				return err
			}
			sender.path = r.Thread.Path
			s.children[parent] = sender
		}
		if c, ok := s.children[id]; ok {
			c.accept(s, agentInput{parent, agentPrompt(sender.path, call, spawn)}, spawn)
			s.children[id] = c
		}
		return nil
	})
}

func (it item) inputText() string {
	var parts []struct{ Type, Text string }
	if json.Unmarshal(it.Content, &parts) != nil {
		return ""
	}
	var texts []string
	for _, part := range parts {
		if part.Type == "text" && part.Text != "" {
			texts = append(texts, part.Text)
		}
	}
	return strings.Join(texts, "\n")
}

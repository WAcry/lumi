package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type childTurn struct {
	id     string // empty until turn/started, retained after completion
	active bool
	agent  core.Agent
	prompt string
	sent   bool
	path   string
}

func (c *childTurn) sendPrompt(s *session) {
	info := c.agent
	s.emit(core.Event{Agent: &info, Kind: core.EvInput, TurnID: c.id, Text: c.prompt})
	c.sent = true
}

// A native spawn and the child's first turn travel independently. Merge
// late metadata without restarting the child or repeating its first input.
func (s *session) observeChild(parent string, it item, done bool) {
	register := func(id string, spawn bool) {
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
		if spawn && !c.sent && c.prompt == "" {
			c.prompt = it.Prompt
			if c.prompt == "" && it.Type == "subAgentActivity" && it.ID != "" {
				if parent == s.NativeID() {
					c.prompt = spawnPrompt(s.path, it.ID)
				} else if path := s.children[parent].path; path != "" {
					c.prompt = spawnPrompt(path, it.ID)
				} else if !done {
					go s.nestedPrompt(parent, id, it.ID)
				}
			}
		}
		if c.id != "" && c.prompt != "" && !c.sent {
			c.sendPrompt(s)
		} else if c.agent != old && (c.id != "" || c.active) {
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
			register(it.AgentThreadID, it.Kind == "started")
		}
	case "collabAgentToolCall":
		if done && (it.Tool == "spawnAgent" || it.Tool == "resumeAgent") {
			for _, id := range it.ReceiverThreadIDs {
				register(id, it.Tool == "spawnAgent")
			}
		}
	}
}

// V2 omits the assignment from both userMessage and subAgentActivity.
// The activity id is the parent's spawn_agent call id. Only inspect a
// bounded tail of that parent's own rollout at spawn time.
func spawnPrompt(path, id string) string {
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
			if !bytes.Contains(line, []byte("spawn_agent")) {
				continue
			}
			var record struct {
				Type    string
				Payload struct {
					Type, Name, Arguments string
					CallID                string `json:"call_id"`
				}
			}
			if json.Unmarshal(line, &record) != nil || record.Type != "response_item" || record.Payload.Type != "function_call" || record.Payload.Name != "spawn_agent" || record.Payload.CallID != id {
				continue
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
func (s *session) nestedPrompt(parent, id, call string) {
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
		if c, ok := s.children[id]; ok && !c.sent {
			c.prompt = spawnPrompt(sender.path, call)
			if c.prompt != "" && c.id != "" {
				c.sendPrompt(s)
			}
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

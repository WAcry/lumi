package bus

import (
	"errors"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

var errNativeAgent = errors.New("native agent transcripts are read-only; use the owning thread")

// Native agents share the owner's process and requests. Give each a
// separate history topic so the normal subscription, search and paging
// paths work without copying their activity into the owner's conversation.
func (c *change) agentEvent(owner ID, l *live, e core.Event) {
	a := e.Agent
	if a.ID == "" {
		return
	}
	t, exists := c.lookup(l.agents[a.ID])
	wasRunning := exists && t.State == ledger.Running
	if !exists {
		parent := c.thread(owner)
		t = Thread{ID: core.NewThreadID(), Parent: owner, NativeAgent: true, NativeID: a.ID,
			Machine: parent.Machine, Root: parent.Root, Depth: parent.Depth + 1,
			Harness: parent.Harness, Instance: parent.Instance, Cwd: parent.Cwd,
			Name: parent.Harness.DisplayName() + " · " + a.ID[max(0, len(a.ID)-6):], AutoName: true, Created: c.now, State: ledger.Running}
		c.after = append(c.after, func() { l.agents[a.ID] = t.ID })
	}
	if name := strings.TrimSpace(a.Name); name != "" && t.AutoName {
		t.Name, t.AutoName = shorten(name, 100), false
	}
	if a.Model != "" {
		t.Model = a.Model
	}
	if a.Effort != "" {
		t.Effort = a.Effort
	}
	switch e.Kind {
	case core.EvTurnStarted:
		t.Turn++
		t.State = ledger.Running
	case core.EvTurnCompleted:
		switch e.Outcome {
		case core.OutcomeDone:
			t.State = ledger.Idle
		case core.OutcomeFailed:
			t.State = ledger.Failed
		default:
			t.State = ledger.Stopped
		}
	case core.EvInput:
		e.Origin = core.OriginAgent
		sender := l.agents[e.AgentFrom]
		if sender == "" {
			sender = owner
		}
		e.Delivered = []core.Delivered{{From: sender, Kind: "task", Text: e.Text}}
	}
	if running := t.State == ledger.Running; running != wasRunning {
		parent := c.thread(owner)
		if running {
			parent.ActiveAgents++
		} else {
			parent.ActiveAgents--
		}
		c.put(parent)
	}
	e.Agent = nil
	c.put(t)
	if e.Kind != core.EvAgentInfo {
		c.record(t.ID, e)
	}
}

func (c *change) interruptAgent(id ID) {
	t := c.thread(id)
	if t.State == ledger.Running {
		t.State = ledger.Stopped
		c.put(t)
		c.record(id, core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
	}
}

func (c *change) endAgents(l *live) {
	if l != nil {
		for _, id := range l.agents {
			c.interruptAgent(id)
		}
	}
}

package bus

import (
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func (b *Bus) event(id ID, l *live, e core.Event) {
	// Output from an existing background command can be as frequent as
	// text deltas. Move the silence deadline without a ledger transaction.
	work, _ := l.session.(core.BackgroundWork)
	delta := e.Kind == core.EvTextDelta || e.Kind == core.EvReasoningDelta
	if delta || e.Kind == core.EvBackground && work != nil && work.Busy() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.ctx.Err() == nil && b.live[id] == l {
			l.lastEvent = time.Now()
			if !l.idleSince.IsZero() {
				l.idleSince = l.lastEvent
			}
			if e.Kind == core.EvTextDelta && e.Agent == nil {
				l.partial.append(e)
			}
			if delta && b.cfg.Delta != nil {
				b.cfg.Delta(id, e)
			}
		}
		return
	}
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		p := c.edit(l)
		if !e.InstanceWide {
			p.lastEvent = c.now
			p.idleSince = time.Time{}
		}
		if e.Agent != nil {
			c.agentEvent(id, l, e)
			return
		}
		if e.Kind == core.EvBackground {
			return
		}
		t := c.thread(id)
		if (e.Kind == core.EvReady || e.Kind == core.EvTurnStarted) && e.Settings != nil {
			t.Effective = *e.Settings
		}
		if e.Kind == core.EvReady && t.NativeID != l.session.NativeID() {
			t.NativePath = ""
		}
		if e.NativePath != "" {
			t.NativePath = e.NativePath
		}
		switch e.Kind {
		case core.EvReady:
			t.NativeID = l.session.NativeID()
			p.ready = true
			p.nativeBusy = false
		case core.EvSettings:
			// Permission is a user choice, even when the runtime policy changes.
			if next := e.Settings; next != nil {
				old := t.Effective
				if t.Model == old.Model {
					t.Model = next.Model
				}
				if t.Effort == old.Effort {
					t.Effort = next.Effort
				}
				t.Effective = *next
			}
		case core.EvState:
			p.nativeBusy = e.State == core.StateBusy
		case core.EvTurnStarted:
			p.warming = false
			t.State = ledger.Running
			t.Turn++
			p.active, p.turnID = true, e.TurnID
		case core.EvRequest:
			if e.Request != nil {
				if e.Request.Async && privateQuestion(*e.Request) {
					// Async answers become ordinary message text. Only native
					// synchronous RPCs support private answers.
					e = core.Event{Kind: core.EvNotice, Error: "Private questions require a synchronous request."}
					break
				}
				q := c.ask(t, *e.Request)
				q.At = c.now
				e.Request = &q
				t.Requests = append(slices.Clone(t.Requests), q)
			}
		case core.EvRequestResolved:
			if e.Request != nil {
				e.Request = removeRequest(&t, e.Request)
				if e.Resolution != nil {
					for _, q := range e.Request.Questions {
						if q.Secret && e.Resolution.Answers != nil {
							redacted := *e.Resolution
							redacted.Answers = maps.Clone(redacted.Answers)
							redacted.Answers[q.ID] = "[private]"
							e.Resolution = &redacted
						}
					}
				}
				c.after = append(c.after, func() { delete(l.resolving, e.Request.ID) })
			}
		case core.EvMessage:
			if e.ItemID == l.partial.item {
				l.partial = partialAnswer{}
			}
		case core.EvInput:
			for i, m := range c.Pending {
				if m.To == id && m.State == ledger.Delivering && slices.Contains(e.Markers, m.ID) {
					c.ack(i, &e, &t)
				}
			}
			if e.Origin == core.OriginUser {
				t.Held = false
			}
		case core.EvTurnCompleted:
			l.partial = partialAnswer{}
			t.State = ledger.Idle
			p.active, p.turnID = false, ""
			p.nativeBusy = false
			switch e.Outcome {
			case core.OutcomeDone:
				if e.ForkPoint != "" && t.NativeID != "" {
					t.CanFork = true
					e.ForkSession = t.NativeID
				}
			case core.OutcomeInterrupted:
				t.Held = true
			case core.OutcomeFailed:
				if e.Error == "" {
					e.Error = "turn failed"
				}
				c.fail(&t, e.Error)
			}
			unread, _ := c.batch(t)
			p.flush = len(unread) > 0 && (c.Pending[unread[0]].From == User || c.thread(t.Root).Wakes < b.cfg.Budget)
		}
		c.put(t)
		if p.warming {
			// Passive restore refreshes the index only. It must not move
			// a thread to the top of recents or bring it out of archive.
			switch e.Kind {
			case core.EvReady, core.EvState, core.EvSettings, core.EvUsage:
				return
			case core.EvNotice:
				c.appendEvent(id, e)
				return
			}
		}
		c.record(id, e)
		if e.Kind == core.EvInput && len(e.Delivered) > 0 {
			c.chargeWake(t.Root)
		}
		if e.Kind == core.EvTurnCompleted {
			c.complete(id, e.Outcome)
		}
	})
}

func (b *Bus) Interrupt(ctx context.Context, id ID, turn int) error {
	b.mu.Lock()
	t, l := b.state.Threads[id], b.live[id]
	if b.ctx.Err() != nil || l == nil || !l.active || t.State != ledger.Running || t.Turn != turn {
		b.mu.Unlock()
		return errors.New("turn already ended")
	}
	s := l.session
	b.mu.Unlock()
	return s.Interrupt(ctx)
}

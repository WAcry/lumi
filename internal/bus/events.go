package bus

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func (b *Bus) event(id ID, l *live, e core.Event) {
	// Output from an existing background command can be as frequent as
	// text deltas. Move the silence deadline without a ledger transaction.
	work, _ := l.session.(core.BackgroundWork)
	if e.Kind == core.EvTextDelta || e.Kind == core.EvBackground && work != nil && work.Busy() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.ctx.Err() == nil && b.live[id] == l {
			l.lastEvent = time.Now()
			if !l.idleSince.IsZero() {
				l.idleSince = l.lastEvent
			}
			if e.Kind == core.EvTextDelta && b.cfg.Delta != nil {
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
		if e.Kind == core.EvBackground {
			return
		}
		t := c.Threads[id]
		if (e.Kind == core.EvReady || e.Kind == core.EvTurnStarted) && e.Settings != nil {
			t.Effective = *e.Settings
		}
		switch e.Kind {
		case core.EvReady:
			t.NativeID = l.session.NativeID()
			p.ready = true
			p.nativeBusy = false
		case core.EvSettings:
			// Preserve explicit choices queued for the next delivery.
			if next := e.Settings; next != nil {
				old := t.Effective
				if t.Model == old.Model {
					t.Model = next.Model
				}
				if t.Permission == old.Permission {
					t.Permission = next.Permission
				}
				if t.Effort == old.Effort {
					t.Effort = next.Effort
				}
				t.Effective = *next
			}
		case core.EvState:
			p.nativeBusy = e.State == core.StateBusy
		case core.EvTurnStarted:
			t.State = ledger.Running
			t.Turn++
			p.active = true
			p.repliedToParent = false
		case core.EvRequest:
			if e.Request != nil {
				t.Requests = append(slices.Clone(t.Requests), *e.Request)
			}
		case core.EvRequestResolved:
			if e.Request != nil {
				t.Requests = slices.DeleteFunc(slices.Clone(t.Requests), func(q core.Request) bool { return q.ID == e.Request.ID })
				c.after = append(c.after, func() { delete(l.resolving, e.Request.ID) })
			}
		case core.EvInput:
			for i, m := range c.Pending {
				if m.To == id && m.State == ledger.Delivering && slices.Contains(e.Markers, m.ID) {
					c.ack(i, &e)
				}
			}
			if len(e.Delivered) > 0 {
				if t.ID == t.Root {
					t.Wakes++
				} else {
					root := c.Threads[t.Root]
					root.Wakes++
					c.Threads[t.Root] = root
				}
			}
			if e.Origin == core.OriginUser {
				t.Held = false
			}
		case core.EvTurnCompleted:
			t.State = ledger.Idle
			p.active = false
			p.nativeBusy = false
			switch e.Outcome {
			case core.OutcomeInterrupted:
				t.Held = true
			case core.OutcomeFailed:
				t.State = ledger.Failed
				t.Problem = e.Error
				if t.Problem == "" {
					t.Problem = "turn failed"
				}
			}
			unread, _ := c.batch(t)
			p.flush = len(unread) > 0 && (c.Pending[unread[0]].From == User || c.Threads[t.Root].Wakes < b.cfg.Budget)
		}
		c.record(id, e)
		c.Threads[id] = t
		if e.Kind == core.EvTurnCompleted {
			c.complete(t, e, p)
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

// Native request ids are only unique within their own session.
func (b *Bus) Resolve(ctx context.Context, key string, r core.Resolution, answers []string) error {
	thread, qid, _ := strings.Cut(key, "/")
	id := ID(thread)
	b.mu.Lock()
	l := b.live[id]
	qs := b.state.Threads[id].Requests
	i := slices.IndexFunc(qs, func(q core.Request) bool { return q.ID == qid })
	if b.ctx.Err() != nil || l == nil || i < 0 || l.resolving[qid] {
		b.mu.Unlock()
		return errors.New("request not pending")
	}
	q := qs[i]
	if q.Kind == core.RequestQuestion && r.Answers == nil {
		if len(answers) != len(q.Questions) {
			b.mu.Unlock()
			return errors.New("provide one answer per question")
		}
		r.Answers = map[string]string{}
		for i, a := range answers {
			r.Answers[q.Questions[i].ID] = a
		}
	} else {
		// The adapter can publish the accepted answer after Resolve returns.
		r.Answers = maps.Clone(r.Answers)
	}
	l.resolving[qid] = true
	b.mu.Unlock()
	err := l.session.Resolve(ctx, qid, r)
	if err != nil {
		b.mu.Lock()
		delete(l.resolving, qid)
		b.mu.Unlock()
	}
	return err
}

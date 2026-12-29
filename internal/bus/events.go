package bus

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func (b *Bus) event(id ID, l *live, e core.Event) {
	if e.Kind == core.EvTextDelta {
		if b.cfg.Delta != nil {
			b.cfg.Delta(id, e)
		}
		return
	}
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		t := c.Threads[id]
		c.record(id, e)
		switch e.Kind {
		case core.EvReady:
			l.ready = true
			t.Blocked = false
			if t.State == ledger.Starting && !slices.ContainsFunc(c.Pending, func(m Message) bool { return m.To == id && m.State == ledger.Delivering }) {
				t.State = ledger.Idle
			}
		case core.EvState:
			t.Blocked = e.State == core.StateBlocked
		case core.EvTurnStarted:
			t.State = ledger.Running
			t.Turn++
		case core.EvRequest:
			if e.Request != nil {
				t.Requests = append(slices.Clone(t.Requests), *e.Request)
			}
		case core.EvRequestResolved:
			if e.Request != nil {
				t.Requests = slices.DeleteFunc(slices.Clone(t.Requests), func(q core.Request) bool { return q.ID == e.Request.ID })
				delete(l.resolving, e.Request.ID)
			}
		case core.EvInput:
			for i, m := range c.Pending {
				if m.To == id && m.State == ledger.Delivering && slices.Contains(e.Markers, m.ID) {
					c.ack(i)
				}
			}
			if e.Origin == core.OriginUser {
				t.Held = false
				if len(e.Markers) == 0 {
					c.grant(User, id, e.Text)
					c.reset(t.Root)
					if t.ID == t.Root {
						t.Wakes = 0
						t.Paused = false
					}
				}
			}
		case core.EvTurnCompleted:
			t.State = ledger.Idle
			t.Blocked = false
			l.flush = slices.ContainsFunc(c.Pending, func(m Message) bool { return m.To == id && m.State == ledger.Stored })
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
			c.complete(id, e)
		}
		c.Threads[id] = t
	})
}

func (b *Bus) session(id ID) (core.Session, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if l := b.live[id]; l != nil && l.session != nil {
		return l.session, nil
	}
	return nil, errors.New("session not loaded")
}

func (b *Bus) Interrupt(ctx context.Context, id ID) error {
	s, err := b.session(id)
	if err != nil {
		return err
	}
	return s.Interrupt(ctx)
}
func (b *Bus) Terminal(id ID) (core.Terminal, error) {
	s, err := b.session(id)
	if err != nil {
		return nil, err
	}
	term := s.Terminal()
	if term == nil {
		return nil, errors.New("session has no terminal")
	}
	return term, nil
}

// Native request ids are only unique within their own session.
func (b *Bus) Resolve(ctx context.Context, key string, r core.Resolution, answers []string) error {
	thread, qid, _ := strings.Cut(key, "/")
	id := ID(thread)
	b.mu.Lock()
	l := b.live[id]
	qs := b.state.Threads[id].Requests
	i := slices.IndexFunc(qs, func(q core.Request) bool { return q.ID == qid })
	if l == nil || i < 0 || l.resolving[qid] {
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
			r.Answers[q.Questions[i].Text] = a
		}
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

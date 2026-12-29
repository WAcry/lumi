package bus

import (
	"context"
	"errors"
	"fmt"
	"html"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const (
	concurrency = 6
	debounce    = 1500 * time.Millisecond
	maxDelay    = 5 * time.Second
)

type live struct {
	ctx                         context.Context
	cancel                      context.CancelFunc
	session                     core.Session
	ready, checking, submitting bool
	flush                       bool
	resolving                   map[string]bool
}

// plan reserves slots and writes delivering markers in the same transaction as
// the change that made the work runnable. Running counts turns, not processes.
func (b *Bus) plan(c *change) time.Time {
	slots := map[ID]int{}
	for _, t := range c.Threads {
		if t.State == ledger.Running || t.State == ledger.Starting {
			slots[t.Root]++
		}
	}
	var next time.Time
	for _, t := range ordered(c.State) {
		id := t.ID
		l := b.live[id]
		if t.State == ledger.Stopped {
			if l != nil {
				c.after = append(c.after, func() { delete(b.live, id); l.cancel() })
			}
			continue
		}
		if t.State == ledger.Failed || t.Blocked || len(t.Requests) > 0 {
			continue
		}
		if l != nil && (!l.ready || l.checking || l.submitting) {
			continue
		}
		var uncertain []core.MessageID
		for _, m := range c.Pending {
			if m.To == id && m.State == ledger.Delivering {
				uncertain = append(uncertain, m.ID)
			}
		}
		if len(uncertain) > 0 && l != nil {
			// Only a reopened session needs reconciliation. A live submit waits for EvInput.
			if t.State == ledger.Starting {
				c.after = append(c.after, func() { l.checking = true; b.workers.Go(func() { b.reconcile(id, l, uncertain) }) })
			}
			continue
		}
		batch, due := c.batch(t)
		if len(batch) == 0 && len(uncertain) == 0 {
			continue
		}
		auto := len(batch) > 0 && c.Pending[batch[0]].From != User
		root := c.Threads[t.Root]
		if auto && len(uncertain) == 0 && root.Wakes >= b.cfg.Budget {
			root.Paused = true
			c.Threads[root.ID] = root
			if t.State == ledger.Starting || t.State == ledger.Queued {
				if t.State == ledger.Starting {
					slots[t.Root]--
				}
				c.status(id, ledger.Idle)
			}
			continue
		}
		if l != nil && !l.flush && due.After(c.now) {
			if next.IsZero() || due.Before(next) {
				next = due
			}
			// A new session keeps its slot until its first turn. Otherwise
			// a burst of spawns could all start processes during debounce.
			continue
		}
		if t.State != ledger.Running && t.State != ledger.Starting {
			if slots[t.Root] >= concurrency {
				c.status(id, ledger.Queued)
				continue
			}
			slots[t.Root]++
		}
		if l == nil {
			c.status(id, ledger.Starting)
			c.after = append(c.after, func() { b.start(t) })
			continue
		}
		if auto {
			root.Wakes++
			c.Threads[root.ID] = root
		}
		in := c.input(t, batch)
		c.status(id, ledger.Running)
		c.after = append(c.after, func() {
			l.submitting = true
			l.flush = false
			b.workers.Go(func() { b.submit(id, l, in) })
		})
	}
	return next
}

func (c *change) status(id ID, state string) { t := c.Threads[id]; t.State = state; c.Threads[id] = t }

// A held wake group only gates its replies, never the tasks themselves.
func (c *change) batch(t Thread) ([]int, time.Time) {
	busy := t.State == ledger.Running
	var batch []int
	var first, last time.Time
	urgent := false
	for i, m := range c.Pending {
		if m.To != t.ID || m.State != ledger.Stored {
			continue
		}
		if m.From == User {
			if !busy || m.Urgent {
				return []int{i}, time.Time{}
			}
			continue
		}
		if t.Held || busy && !m.Urgent {
			continue
		}
		if m.Kind != "task" && m.WakeGroup != "" && slices.ContainsFunc(c.Pending, func(q Message) bool {
			return q.Kind == "task" && q.WakeGroup == m.WakeGroup && open(q)
		}) {
			continue
		}
		if first.IsZero() {
			first = m.StoredAt
		}
		last = m.StoredAt
		batch = append(batch, i)
		urgent = urgent || m.Urgent
	}
	if urgent || len(batch) == 0 {
		return batch, time.Time{}
	}
	due := last.Add(debounce)
	if limit := first.Add(maxDelay); due.After(limit) {
		due = limit
	}
	return batch, due
}
func (c *change) input(t Thread, batch []int) core.Input {
	in := core.Input{Steer: t.State == ledger.Running, Origin: core.OriginLumi}
	var parts []string
	replies := map[ID]bool{}
	for _, i := range batch {
		m := c.Pending[i]
		if m.Kind == "reply" {
			replies[m.From] = true
		}
	}
	if len(replies) > 0 {
		var siblings []string
		for _, child := range ordered(c.State) {
			if child.Parent == t.ID && !replies[child.ID] && (child.State == ledger.Running || child.State == ledger.Starting) {
				siblings = append(siblings, label(child))
			}
		}
		if len(siblings) > 0 {
			c.note(t.ID, "Still running: "+strings.Join(siblings, ", ")+". Does this result change their premise? If so, forward what they need.", "")
			batch = append(batch, len(c.Pending)-1)
		}
	}
	for _, i := range batch {
		m := &c.Pending[i]
		m.State = ledger.Delivering
		m.DeliveringAt = c.now
		in.Markers = append(in.Markers, m.ID)
		if m.From == User {
			in.Origin = core.OriginUser
			in.Text = m.Text
			return in
		}
		attrs := fmt.Sprintf(`id="%s" from="%s"`, m.ID, m.From)
		if m.From != lumi {
			in.Origin = core.OriginAgent
			p := c.Threads[m.From]
			attrs += fmt.Sprintf(` from-name="%s" harness="%s" model="%s"`, html.EscapeString(p.Name), p.Harness, html.EscapeString(p.Model))
		}
		attrs += fmt.Sprintf(` kind="%s"`, m.Kind)
		if m.ReplyTo != "" {
			attrs += fmt.Sprintf(` reply-to="%s"`, m.ReplyTo)
		}
		parts = append(parts, "<lumi-message "+attrs+">\n"+m.Text+"\n</lumi-message>")
	}
	in.Text = strings.Join(parts, "\n")
	return in
}

func (b *Bus) start(t Thread) {
	ctx, cancel := context.WithCancel(b.ctx)
	l := &live{ctx: ctx, cancel: cancel, resolving: make(map[string]bool)}
	b.live[t.ID] = l
	b.workers.Go(func() {
		defer cancel()
		s, cleanup, err := b.cfg.Open(ctx, t)
		if cleanup != nil {
			defer cleanup()
		}
		if err != nil {
			b.exited(t.ID, l, core.Event{Kind: core.EvExited, Error: err.Error()})
			return
		}
		b.apply(func(c *change) {
			if b.live[t.ID] != l {
				return
			}
			l.session = s
			u := c.Threads[t.ID]
			u.NativeID = s.NativeID()
			u.Loaded = true
			c.Threads[t.ID] = u
		})
		for {
			select {
			case <-ctx.Done():
				closeCtx, done := context.WithTimeout(context.Background(), 5*time.Second)
				defer done()
				finished := make(chan struct{})
				go func() { defer close(finished); s.Close(closeCtx) }()
				for {
					select {
					case <-finished:
						return
					case <-closeCtx.Done():
						return
					case _, ok := <-s.Events():
						if !ok {
							return
						}
					}
				}
			case e, ok := <-s.Events():
				if !ok {
					e = core.Event{Kind: core.EvExited, Error: "session closed"}
				}
				if e.Kind == core.EvExited {
					b.exited(t.ID, l, e)
					return
				}
				b.event(t.ID, l, e)
			}
		}
	})
}

func (b *Bus) exited(id ID, l *live, e core.Event) {
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		delete(b.live, id)
		c.record(id, e)
		t := c.Threads[id]
		t.Loaded = false
		t.Requests = nil
		t.Blocked = false
		if e.Error != "" || t.State == ledger.Running || t.State == ledger.Starting {
			t.State = ledger.Failed
			t.Problem = e.Error
			if t.Problem == "" {
				t.Problem = "session exited"
			}
		}
		c.Threads[id] = t
	})
}

func (b *Bus) reconcile(id ID, l *live, markers []core.MessageID) {
	found := map[core.MessageID]bool{}
	var err error
	for _, m := range markers {
		found[m], err = l.session.Contains(l.ctx, m)
		if err != nil {
			break
		}
	}
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		l.checking = false
		if err != nil {
			t := c.Threads[id]
			t.State = ledger.Failed
			t.Problem = err.Error()
			t.Loaded = false
			c.Threads[id] = t
			delete(b.live, id)
			l.cancel()
			return
		}
		for i, m := range c.Pending {
			if m.To == id && m.State == ledger.Delivering {
				if found[m.ID] {
					c.ack(i)
				} else {
					c.Pending[i].State = ledger.Stored
				}
			}
		}
		c.status(id, ledger.Idle)
	})
}

func (b *Bus) submit(id ID, l *live, in core.Input) {
	err := l.session.Submit(l.ctx, in)
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		l.submitting = false
		if err == nil {
			return
		}
		t := c.Threads[id]
		if errors.Is(err, core.ErrBusy) {
			for i, m := range c.Pending {
				if m.State == ledger.Delivering && slices.Contains(in.Markers, m.ID) {
					c.Pending[i].State = ledger.Stored
				}
			}
			if in.Origin != core.OriginUser {
				r := c.Threads[t.Root]
				if r.Wakes > 0 {
					r.Wakes--
				}
				c.Threads[t.Root] = r
			}
			return
		}
		// An I/O error can follow acceptance. Reopen and check Contains on retry.
		t.State = ledger.Failed
		t.Problem = err.Error()
		t.Loaded = false
		c.record(id, core.Event{Kind: core.EvNotice, Error: t.Problem})
		c.Threads[id] = t
		delete(b.live, id)
		l.cancel()
	})
}

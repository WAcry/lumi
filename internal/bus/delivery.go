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
	agents    map[string]ID
	ctx       context.Context
	cancel    context.CancelFunc
	session   core.Session
	resolving map[string]bool
	partial   partialAnswer
	progress
}

// Restart recovery can check the previous transcript as soon as a
// session is ready. An unconfirmed steer may still be entering a live
// successor turn, so its receipt can only be checked after that turn.
type receiptCheck struct {
	markers  []core.MessageID
	whenIdle bool
}

// The planner sees the new flags immediately. Only a successful commit
// publishes them to the session and starts any resulting work.
type progress struct {
	warming                     bool // restored by an open pane, no turn requested yet
	ready, checking, submitting bool
	flush, active, nativeBusy   bool
	turnID                      string
	recover                     *receiptCheck
	lastEvent, idleSince        time.Time
}

func (c *change) progress(l *live) *progress {
	if p := c.updates[l]; p != nil {
		return p
	}
	return &l.progress
}

func (c *change) edit(l *live) *progress {
	if p := c.updates[l]; p != nil {
		return p
	}
	if c.updates == nil {
		c.updates = make(map[*live]*progress)
	}
	p := l.progress
	c.updates[l] = &p
	return &p
}

func clearSession(t *Thread) {
	t.Loaded = false
	t.ActiveAgents = 0
	if t.State == ledger.Stopped {
		t.Requests = nil
	} else {
		// Async questions have no native RPC to lose on unload or restart.
		t.Requests = slices.DeleteFunc(slices.Clone(t.Requests), func(q core.Request) bool { return !q.Async })
	}
}

func (b *Bus) scheduleUnload(c *change, t *Thread) {
	c.endAgents(b.live[t.ID])
	clearSession(t)
	id := t.ID
	c.after = append(c.after, func() { b.unload(id) })
}

func (b *Bus) unload(id ID) {
	if l := b.live[id]; l != nil {
		delete(b.live, id)
		clear(l.resolving)
		l.cancel()
	}
	if b.cfg.Clear != nil {
		b.cfg.Clear(id)
	}
}

// plan reserves slots and writes delivering markers in the same transaction as
// the change that made the work runnable. Running counts turns, not processes.
func (b *Bus) plan(c *change) time.Time {
	slots, blocked := map[ID]int{}, map[ID]int{}
	// Only live sessions occupy slots. Only pending deliveries, recoveries
	// and reservations can require planning, regardless of library size.
	work := make(map[ID]Thread)
	for id, l := range b.live {
		t := c.thread(id)
		if t.State == ledger.Running || t.State == ledger.Starting {
			slots[t.Root]++
			if t.State == ledger.Running && blocking(t) {
				blocked[t.Root]++
			}
		}
		if t.State == ledger.Starting || c.progress(l).recover != nil {
			work[id] = t
		}
	}
	for _, m := range c.Pending {
		if m.State != ledger.InContext {
			work[m.To] = c.thread(m.To)
		}
	}
	var next time.Time
	for _, t := range ordered(work) {
		id := t.ID
		l := b.live[id]
		if t.NativeAgent || t.State == ledger.Stopped || t.State == ledger.Failed || blocking(t) {
			continue
		}
		// A clean exit can unblock pending input. Plan against the new
		// unloaded state even though the old session still awaits commit.
		if l != nil && l.session != nil && !t.Loaded {
			l = nil
		}
		var uncertain []core.MessageID
		var flush bool
		if l != nil {
			p := c.progress(l)
			if !p.ready || p.checking || p.submitting {
				continue
			}
			if pending := p.recover; pending != nil {
				if pending.whenIdle && p.active {
					continue
				}
				markers := pending.markers
				c.edit(l).checking = true
				c.after = append(c.after, func() { b.workers.Go(func() { b.reconcile(id, l, markers) }) })
				continue
			}
			flush = p.flush
		}
		for _, m := range c.Pending {
			if m.To == id && m.State == ledger.Delivering {
				uncertain = append(uncertain, m.ID)
			}
		}
		if len(uncertain) > 0 && l != nil {
			continue // A live submit waits for EvInput.
		}
		batch, due := c.batch(t)
		if len(batch) == 0 && len(uncertain) == 0 {
			// A queued question may have been answered or withdrawn before
			// the recipient got a slot or its session became ready.
			if t.State == ledger.Queued || t.State == ledger.Starting {
				if t.State == ledger.Starting {
					slots[t.Root]--
				}
				c.status(id, ledger.Idle)
			}
			continue
		}
		auto := len(batch) > 0 && c.Pending[batch[0]].From != User
		root := c.thread(t.Root)
		if auto && len(uncertain) == 0 && root.Wakes >= b.cfg.Budget {
			root.Paused = true
			c.put(root)
			if t.State == ledger.Starting || t.State == ledger.Queued {
				if t.State == ledger.Starting {
					slots[t.Root]--
				}
				c.status(id, ledger.Idle)
			}
			continue
		}
		if l != nil && !flush && due.After(c.now) {
			if next.IsZero() || due.Before(next) {
				next = due
			}
			// A new session keeps its slot until its first turn. Otherwise
			// a burst of spawns could all start processes during debounce.
			continue
		}
		if t.State != ledger.Running && t.State != ledger.Starting {
			// A synchronous question can otherwise occupy the last slot
			// its own responder needs. Only responders may borrow a slot.
			if n := slots[t.Root]; n >= concurrency && (n >= concurrency+blocked[t.Root] || !c.canAnswer(t)) {
				c.status(id, ledger.Queued)
				continue
			}
			slots[t.Root]++
		}
		if l == nil {
			c.status(id, ledger.Starting)
			c.after = append(c.after, func() { b.start(t, uncertain, false) })
			continue
		}
		c.edit(l).warming = false
		in := c.input(t, batch)
		if in.Steer {
			in.ExpectedTurn = c.progress(l).turnID
		}
		c.status(id, ledger.Running)
		c.after = append(c.after, func() {
			l.submitting = true
			l.flush = false
			b.workers.Go(func() { b.submit(id, l, in) })
		})
	}
	return next
}

func (c *change) status(id ID, state string) { t := c.thread(id); t.State = state; c.put(t) }

func (c *change) batch(t Thread) ([]int, time.Time) {
	busy := t.State == ledger.Running
	var batch []int
	var first, last time.Time
	steer := false
	for i, m := range c.Pending {
		if m.To != t.ID || m.State != ledger.Stored {
			continue
		}
		if busy && (!m.Steer || m.TargetTurn == 0 || m.TargetTurn != t.Turn) {
			continue
		}
		if m.From == User {
			return []int{i}, time.Time{}
		}
		if t.Held {
			continue
		}
		if first.IsZero() {
			first = m.StoredAt
		}
		last = m.StoredAt
		batch = append(batch, i)
		steer = steer || m.Steer
	}
	if steer || len(batch) == 0 {
		return batch, time.Time{}
	}
	due := last.Add(debounce)
	if limit := first.Add(maxDelay); due.After(limit) {
		due = limit
	}
	return batch, due
}

const taskHint = `Your parent thread %[1]s created you for this task. Your final response stays here. Deliver your result with thread_send(to="%[1]s", reply_to="%[2]s", message=…). Send earlier messages without reply_to only for major milestones, blockers, questions or findings that change the plan.`

func (c *change) input(t Thread, batch []int) core.Input {
	in := core.Input{Steer: t.State == ledger.Running, Origin: core.OriginLumi, Settings: t.Settings}
	var parts []string
	// Report outstanding assignments, not session activity: a child can
	// finish its assignment and continue a private conversation.
	if slices.ContainsFunc(batch, func(i int) bool {
		m := c.Pending[i]
		return m.Kind == "reply" && m.DeliveringAt.IsZero()
	}) {
		var others []string
		for _, m := range c.Pending {
			if m.From == t.ID && m.Kind == "task" && open(m) {
				others = append(others, label(c.thread(m.To)))
			}
		}
		if len(others) > 0 {
			c.note(t.ID, "Other outstanding tasks: "+strings.Join(others, ", ")+".")
			batch = append(batch, len(c.Pending)-1)
		}
	}
	for _, i := range batch {
		m := &c.Pending[i]
		m.State = ledger.Delivering
		m.Steer = in.Steer
		m.DeliveringAt = c.now
		in.Markers = append(in.Markers, m.ID)
		if m.From == User {
			// A replayed or newly queued user question already resumes this
			// session. Do not wake the model again once it has answered.
			for j, pending := range c.Pending {
				if pending.To == t.ID && pending.Kind == "resume" && pending.State == ledger.Stored {
					c.settle(j, "superseded")
				}
			}
			in.Origin = core.OriginUser
			in.Compact = m.Kind == "compact"
			in.Text = m.Text
			in.Parts = slices.Clone(m.Parts)
			in.Answers = slices.Clone(m.Answers)
			if sideQuestion(&t, m) {
				attachSideContext(&in, *t.PendingIntro)
			}
			return in
		}
		attrs := fmt.Sprintf(`id="%s" from="%s"`, m.ID, m.From)
		if m.From != lumi {
			in.Origin = core.OriginAgent
		}
		attrs += fmt.Sprintf(` kind="%s"`, m.Kind)
		if m.ReplyTo != "" {
			attrs += fmt.Sprintf(` reply-to="%s"`, m.ReplyTo)
		}
		if m.Request != "" {
			attrs += fmt.Sprintf(` request="%s"`, html.EscapeString(m.Request))
		}
		if m.NeedsReply {
			attrs += ` needs-reply="true"`
		}
		parts = append(parts, "<lumi-message "+attrs+">\n"+m.Text+"\n</lumi-message>")
		switch {
		case m.Kind == "question":
			parts = append(parts, fmt.Sprintf(`Answer with thread_answer(request=%q, answers=[…]). Ask the user if you need their input.`, m.Request))
		case m.NeedsReply && m.Kind == "task":
			parts = append(parts, fmt.Sprintf(taskHint, m.From, m.ID))
		case m.NeedsReply:
			parts = append(parts, fmt.Sprintf(`Reply with thread_send(to="%s", reply_to="%s", message=…).`, m.From, m.ID))
		}
	}
	in.Text = strings.Join(parts, "\n")
	return in
}

func (b *Bus) start(t Thread, markers []core.MessageID, warming bool) {
	ctx, cancel := context.WithCancel(b.ctx)
	l := &live{ctx: ctx, cancel: cancel, resolving: make(map[string]bool)}
	l.warming = warming
	if len(markers) != 0 {
		l.recover = &receiptCheck{markers: markers}
	}
	l.agents = make(map[string]ID)
	if t.Turn > 0 {
		for id, agent := range b.state.Threads {
			if agent.NativeAgent && agent.Parent == t.ID {
				l.agents[agent.NativeID] = id
			}
		}
	}
	b.live[t.ID] = l
	// The ledger can accept a delivery as soon as unload commits.
	// Wait outside the bus lock before reopening the same native ID.
	previous := b.finishing[t.ID]
	finished := make(chan struct{})
	b.finishing[t.ID] = finished
	b.workers.Go(func() {
		defer func() {
			b.mu.Lock()
			if b.finishing[t.ID] == finished {
				delete(b.finishing, t.ID)
			}
			close(finished)
			b.mu.Unlock()
		}()
		defer cancel()
		if previous != nil {
			<-previous
			if ctx.Err() != nil {
				return
			}
		}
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
			c.after = append(c.after, func() { l.session = s })
			u := c.thread(t.ID)
			u.NativeID = s.NativeID()
			u.Loaded = true
			c.put(u)
		})
		for {
			select {
			case <-ctx.Done():
				b.closeSession(t.ID, s)
				return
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

// Keep draining until Close returns, even if Events closes before cleanup
// finishes. A daemon shutdown still has a five-second grace period.
func (b *Bus) closeSession(id ID, s core.Session) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	closed := make(chan error, 1)
	go func() { closed <- s.Close(ctx) }()
	events, timeout := s.Events(), ctx.Done()
	for {
		select {
		case err := <-closed:
			if err != nil {
				b.apply(func(c *change) {
					if c.thread(id).State == ledger.Stopped {
						c.record(id, core.Event{Kind: core.EvNotice, Error: err.Error()})
					}
				})
			}
			return
		case <-timeout:
			if b.ctx.Err() != nil {
				return
			}
			// Never reopen a native ID while its old process is closing.
			timeout = b.ctx.Done()
		case _, ok := <-events:
			if !ok {
				events = nil
			}
		}
	}
}

func (b *Bus) exited(id ID, l *live, e core.Event) {
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		t := c.thread(id)
		b.scheduleUnload(c, &t)
		if l.warming && !b.hasDelivery(c, t) {
			// Opening history must never turn a readable thread into a
			// failed assignment. A real send will attempt a fresh open.
			c.put(t)
			return
		}
		c.record(id, e)
		if e.Error != "" || t.State == ledger.Running || t.State == ledger.Starting {
			if e.Error == "" {
				e.Error = "session exited"
			}
			c.fail(&t, e.Error)
		}
		c.put(t)
	})
}

func (c *change) chargeWake(root ID) {
	t := c.thread(root)
	t.Wakes++
	c.put(t)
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
		p := c.edit(l)
		p.checking = false
		if err != nil && p.active {
			// An autonomous turn started during the lookup. A read error
			// must not cause session teardown to interrupt unrelated work.
			p.recover = &receiptCheck{markers: markers, whenIdle: true}
			return
		}
		p.recover = nil
		if err != nil {
			t := c.thread(id)
			c.fail(&t, err.Error())
			b.scheduleUnload(c, &t)
			c.put(t)
			return
		}
		// Only one batch can be delivering to this thread at a time.
		automatic := false
		for i, m := range c.Pending {
			if accepted, checked := found[m.ID]; checked && m.State == ledger.Delivering {
				if accepted {
					origin := core.OriginAgent
					if m.From == User {
						origin = core.OriginUser
					} else if m.From == lumi {
						origin = core.OriginLumi
					}
					e := core.Event{Kind: core.EvInput, Origin: origin, Markers: []core.MessageID{m.ID}, Text: m.Text}
					t := c.thread(id)
					c.ack(i, &e, &t)
					if t.State == ledger.Idle && !m.NeedsReply {
						c.settle(i, "delivered")
					}
					c.put(t)
					automatic = automatic || len(e.Delivered) > 0
					c.record(id, e)
				} else {
					c.Pending[i].State = ledger.Stored
					c.Pending[i].Steer = false
				}
			}
		}
		if automatic {
			c.chargeWake(c.thread(id).Root)
		}
		if c.thread(id).State == ledger.Starting {
			c.status(id, ledger.Idle)
		}
	})
}

func (b *Bus) submit(id ID, l *live, in core.Input) {
	err := l.session.Submit(l.ctx, in)
	b.apply(func(c *change) {
		if b.live[id] != l {
			return
		}
		p := c.edit(l)
		p.submitting = false
		if err == nil {
			return
		}
		if errors.Is(err, core.ErrUnconfirmed) {
			p.recover = &receiptCheck{markers: in.Markers, whenIdle: true}
			return
		}
		t := c.thread(id)
		// An interrupted turn can reject a steer before it has been read.
		// Keep agent messages and answers in the inbox for the next turn.
		unread := in.Steer && errors.Is(err, core.ErrRejected) && (in.Origin != core.OriginUser || len(in.Answers) != 0)
		if errors.Is(err, core.ErrBusy) || unread {
			for i, m := range c.Pending {
				if m.State == ledger.Delivering && slices.Contains(in.Markers, m.ID) {
					c.Pending[i].State = ledger.Stored
					if in.Steer {
						c.Pending[i].Steer = false
					}
				}
			}
			return
		}
		if errors.Is(err, core.ErrRejected) {
			// Release the reserved slot, but never end an actual turn.
			if !in.Steer && !p.active && t.State == ledger.Running {
				c.status(id, ledger.Idle)
			}
			e := core.Event{Kind: core.EvNotice, Origin: in.Origin, Markers: in.Markers, Error: err.Error()}
			for i, m := range c.Pending {
				if m.State != ledger.Delivering || !slices.Contains(in.Markers, m.ID) {
					continue
				}
				c.settle(i, string(core.OutcomeFailed))
				c.Pending[i].Error = err.Error()
				if m.From == User {
					e.Text, e.Parts, e.Steer, e.SentAt = m.Text, m.Parts, m.Steer, m.StoredAt
				}
				if (m.NeedsReply || m.ReplyTo != "") && c.thread(m.From).State != ledger.Stopped {
					c.note(m.From, fmt.Sprintf("Your message %s could not be delivered to %s: %s", m.ID, label(t), err))
				}
			}
			c.record(id, e)
			return
		}
		// An I/O error can follow acceptance. Reopen and check Contains on retry.
		c.fail(&t, err.Error())
		b.scheduleUnload(c, &t)
		c.record(id, core.Event{Kind: core.EvNotice, Error: t.Problem})
		c.put(t)
	})
}

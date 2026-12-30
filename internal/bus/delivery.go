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
	ctx       context.Context
	cancel    context.CancelFunc
	session   core.Session
	resolving map[string]bool
	terminals int
	progress
}

// The planner sees the new flags immediately. Only a successful commit
// publishes them to the session and starts any resulting work.
type progress struct {
	ready, checking, submitting bool
	flush, active, nativeBusy   bool
	recover                     []core.MessageID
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
	t.LoadRequested = false
	t.Requests = nil
	t.Blocked = false
}

func (b *Bus) scheduleUnload(c *change, t *Thread) {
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

// Load requests a process, without creating a message or resetting wake or
// interrupt policies. The normal planner owns the slot until EvReady.
func (b *Bus) Load(id ID, cmd string) error {
	return b.update(func(c *change) error {
		t, ok := c.Threads[id]
		if !ok {
			return errors.New("unknown thread")
		}
		if t.State == ledger.Stopped {
			return errors.New("thread stopped")
		}
		if l := b.live[id]; t.Loaded && l != nil {
			// Give an explicit load a full interval to open its terminal
			// even if the previous deadline is due in this transaction.
			c.edit(l).idleSince = time.Time{}
		}
		if !t.Loaded && b.live[id] == nil && t.State != ledger.Queued {
			if t.State == ledger.Failed {
				// Retrying uncertain delivery requires explicit user input.
				t.RetryHeld = slices.ContainsFunc(c.Pending, func(m Message) bool {
					return m.To == id && (m.State == ledger.Stored || m.State == ledger.Delivering)
				})
				t.State, t.Problem = ledger.Idle, ""
			}
			t.LoadRequested = true
			c.Threads[id] = t
		}
		c.cmd, c.result = cmd, true
		return nil
	})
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
		if t.State == ledger.Stopped || t.State == ledger.Failed || t.Blocked || len(t.Requests) > 0 ||
			t.RetryHeld && !t.LoadRequested {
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
			if len(p.recover) > 0 {
				markers := p.recover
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
		if !t.LoadRequested && len(batch) == 0 && len(uncertain) == 0 {
			continue
		}
		auto := len(batch) > 0 && c.Pending[batch[0]].From != User
		root := c.Threads[t.Root]
		if !t.LoadRequested && auto && len(uncertain) == 0 && root.Wakes >= b.cfg.Budget {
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
		if l != nil && !flush && due.After(c.now) {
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
			c.after = append(c.after, func() { b.start(t, uncertain) })
			continue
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
			// Claude expands attachments only at the idle prompt.
			attachments := t.Harness == core.HarnessClaude && slices.ContainsFunc(m.Parts, func(p core.Part) bool {
				return p.Kind == core.PartFile || p.Kind == core.PartDirectory || p.Kind == core.PartImage
			})
			if !busy || m.Urgent && !attachments {
				return []int{i}, time.Time{}
			}
			continue
		}
		grouped := m.Kind != "task" && m.WakeGroup != ""
		isUrgent := m.Urgent && !grouped
		if t.Held || busy && !isUrgent {
			continue
		}
		if grouped && slices.ContainsFunc(c.Pending, func(q Message) bool {
			return q.Kind == "task" && q.WakeGroup == m.WakeGroup && open(q)
		}) {
			continue
		}
		if first.IsZero() {
			first = m.StoredAt
		}
		last = m.StoredAt
		batch = append(batch, i)
		urgent = urgent || isUrgent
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

const replyHint = "Messages marked needs-reply expect an answer. Your final message becomes that answer automatically when you end a turn with nothing pending: everything you asked or handed out has been answered, and no new message is waiting for you. Make it a complete report. Ending a turn while you wait sends nothing. If you find something that changes a task's premise, tell its sender right away with thread_send, without reply_to. To ask the sender something, use thread_send with needs_reply and end your turn; the answer will wake you."

const replyReminder = "You still owe an answer to %s. Your final message will be sent as that answer once nothing is pending, so make it the complete report, not only a response to the messages above."

func (c *change) input(t Thread, batch []int) core.Input {
	in := core.Input{Steer: t.State == ledger.Running, Origin: core.OriginLumi, Settings: t.Settings}
	var parts []string
	replies := map[ID]bool{}
	fresh := false
	for _, i := range batch {
		m := c.Pending[i]
		if m.Kind == "reply" {
			replies[m.From] = true
			// On redelivery the original note is already in the batch.
			fresh = fresh || m.DeliveringAt.IsZero()
		}
	}
	if fresh {
		var siblings []string
		for _, child := range ordered(c.State) {
			if child.Parent == t.ID && !replies[child.ID] && (child.State == ledger.Running || child.State == ledger.Starting) {
				siblings = append(siblings, label(child))
			}
		}
		if len(siblings) > 0 {
			c.note(t.ID, "Threads you started that are still working: "+strings.Join(siblings, ", ")+". If this result changes what they should do, send them what they need with thread_send.", "")
			batch = append(batch, len(c.Pending)-1)
		}
	}
	needsReply := false
	for _, i := range batch {
		m := &c.Pending[i]
		m.State = ledger.Delivering
		m.DeliveringAt = c.now
		in.Markers = append(in.Markers, m.ID)
		if m.From == User {
			in.Origin = core.OriginUser
			in.Text = m.Text
			in.Parts = slices.Clone(m.Parts)
			return in
		}
		attrs := fmt.Sprintf(`id="%s" from="%s"`, m.ID, m.From)
		if m.From != lumi {
			in.Origin = core.OriginAgent
			p := c.Threads[m.From]
			attrs += fmt.Sprintf(` from-name="%s" harness="%s" model="%s"`, html.EscapeString(p.Name), p.Harness, html.EscapeString(model(p)))
		}
		attrs += fmt.Sprintf(` kind="%s"`, m.Kind)
		if m.ReplyTo != "" {
			attrs += fmt.Sprintf(` reply-to="%s"`, m.ReplyTo)
		}
		if m.NeedsReply {
			attrs += ` needs-reply="true"`
			needsReply = true
		}
		parts = append(parts, "<lumi-message "+attrs+">\n"+m.Text+"\n</lumi-message>")
	}
	if needsReply {
		parts = append(parts, replyHint)
	} else {
		var owed []string
		for _, m := range c.Pending {
			if m.To == t.ID && m.NeedsReply && m.State == ledger.InContext {
				owed = append(owed, fmt.Sprintf("%s from %s", m.ID, label(c.Threads[m.From])))
			}
		}
		if len(owed) > 0 {
			parts = append(parts, fmt.Sprintf(replyReminder, strings.Join(owed, "; ")))
		}
	}
	in.Text = strings.Join(parts, "\n")
	return in
}

func (b *Bus) start(t Thread, markers []core.MessageID) {
	ctx, cancel := context.WithCancel(b.ctx)
	l := &live{ctx: ctx, cancel: cancel, resolving: make(map[string]bool), progress: progress{recover: markers}}
	b.live[t.ID] = l
	// The ledger can accept a load or delivery as soon as unload commits.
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
			u := c.Threads[t.ID]
			u.NativeID = s.NativeID()
			u.Loaded = true
			c.Threads[t.ID] = u
		})
		for {
			select {
			case <-ctx.Done():
				b.closeSession(s)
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
func (b *Bus) closeSession(s core.Session) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	closed := make(chan struct{})
	go func() { defer close(closed); s.Close(ctx) }()
	events, timeout := s.Events(), ctx.Done()
	for {
		select {
		case <-closed:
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
		c.record(id, e)
		t := c.Threads[id]
		b.scheduleUnload(c, &t)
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
		p := c.edit(l)
		p.checking = false
		p.recover = nil
		if err != nil {
			t := c.Threads[id]
			t.State = ledger.Failed
			t.Problem = err.Error()
			b.scheduleUnload(c, &t)
			c.Threads[id] = t
			return
		}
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
					c.ack(i, &e)
					c.record(id, e)
				} else {
					c.Pending[i].State = ledger.Stored
				}
			}
		}
		if c.Threads[id].State == ledger.Starting {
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
		t := c.Threads[id]
		if errors.Is(err, core.ErrBusy) {
			for i, m := range c.Pending {
				if m.State == ledger.Delivering && slices.Contains(in.Markers, m.ID) {
					c.Pending[i].State = ledger.Stored
				}
			}
			return
		}
		if errors.Is(err, core.ErrRejected) {
			// Release the reserved slot, but never end an actual turn.
			if !in.Steer && !p.active && t.State == ledger.Running {
				c.status(id, ledger.Idle)
			}
			for i, m := range c.Pending {
				if m.State != ledger.Delivering || !slices.Contains(in.Markers, m.ID) {
					continue
				}
				c.settle(i, string(core.OutcomeFailed))
				c.Pending[i].Error = err.Error()
				if m.NeedsReply && c.Threads[m.From].State != ledger.Stopped {
					c.note(m.From, fmt.Sprintf("Your message %s could not be delivered to %s: %s", m.ID, label(t), err), m.WakeGroup)
				}
			}
			e := core.Event{Kind: core.EvNotice, Origin: in.Origin, Markers: in.Markers, Error: err.Error()}
			if in.Origin == core.OriginUser {
				e.Text, e.Parts = in.Text, in.Parts
			}
			c.record(id, e)
			return
		}
		// An I/O error can follow acceptance. Reopen and check Contains on retry.
		t.State = ledger.Failed
		t.Problem = err.Error()
		b.scheduleUnload(c, &t)
		c.record(id, core.Event{Kind: core.EvNotice, Error: t.Problem})
		c.Threads[id] = t
	})
}

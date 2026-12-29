// Package bus serializes ledger transitions, never harness or network I/O.
package bus

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type ID = core.ThreadID
type Thread = ledger.Thread
type Message = ledger.Message

const User ID = "user"
const lumi ID = "lumi"

type Config struct {
	Instances map[string]core.Instance
	Default   string
	Budget    int
	// Open builds the session environment and mounts the per-thread MCP endpoint.
	Open    func(context.Context, Thread) (core.Session, func(), error)
	Publish func(ledger.Record)
	Delta   func(ID, core.Event)
	Clear   func(ID)
}

type Bus struct {
	mu      sync.Mutex
	db      *ledger.DB
	cfg     Config
	ctx     context.Context
	cancel  context.CancelCauseFunc
	workers sync.WaitGroup
	state   ledger.State
	live    map[ID]*live
	timer   *time.Timer
}

// A change is private until Commit succeeds. Effects run after commit.
type change struct {
	ledger.State
	events  []ledger.Record
	after   []func()
	updates map[*live]*progress
	cmd     string
	result  any
	now     time.Time
}

func Open(db *ledger.DB, cfg Config) (*Bus, error) {
	s, err := db.Load()
	if err != nil {
		return nil, err
	}
	if cfg.Budget <= 0 {
		cfg.Budget = 30
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	b := &Bus{db: db, cfg: cfg, ctx: ctx, cancel: cancel, state: s, live: make(map[ID]*live)}
	err = b.update(func(c *change) error {
		for id, t := range c.Threads {
			clearSession(&t)
			switch t.State {
			case ledger.Running, ledger.Starting:
				t.State = ledger.Idle
				c.record(id, core.Event{Kind: core.EvNotice, Text: "Interrupted by a lumid restart"})
				c.note(id, "lumid restarted and cut off your last turn. Continue where you left off.", "")
			}
			c.Threads[id] = t
		}
		c.settleStopped("")
		return nil
	})
	if err != nil {
		cancel(err)
		return nil, err
	}
	return b, nil
}
func (b *Bus) Done() <-chan struct{} { return b.ctx.Done() }
func (b *Bus) Err() error            { return context.Cause(b.ctx) }

func (b *Bus) fatal(err error) error {
	slog.Error("ledger commit failed, stopping bus", "error", err)
	b.cancel(err)
	return err
}

// SaveCommand persists results for commands without a state transition.
func (b *Bus) SaveCommand(id string, data []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.Err(); err != nil {
		return err
	}
	if err := b.db.SaveCommand(id, data); err != nil {
		return b.fatal(err)
	}
	return nil
}

func (b *Bus) Close() {
	b.mu.Lock()
	b.cancel(nil)
	if b.timer != nil {
		b.timer.Stop()
	}
	for id := range b.live {
		t := b.state.Threads[id]
		clearSession(&t)
		b.state.Threads[id] = t
		b.unload(id)
	}
	b.mu.Unlock()
	b.workers.Wait()
}

func (b *Bus) update(fn func(*change) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ctx.Err() != nil {
		return b.Err()
	}
	c := &change{State: b.state.Clone(), now: time.Now().UTC()}
	if err := fn(c); err != nil {
		return err
	}
	c.checkCycles()
	next := b.plan(c)
	var changed []Thread
	for id, t := range c.Threads {
		old := b.state.Threads[id]
		if !reflect.DeepEqual(old, t) {
			changed = append(changed, t)
		}
		summary := describe(c.State, t)
		if old.ID == "" || !reflect.DeepEqual(summary, describe(b.state, old)) {
			c.events = append(c.events, ledger.Record{Topic: "index", Data: ledger.JSON(summary)})
		}
	}
	if err := b.db.Commit(b.state, c.State, changed, c.events, c.cmd, ledger.JSON(map[string]any{"result": c.result})); err != nil {
		return b.fatal(err)
	}
	c.Pending = slices.DeleteFunc(c.Pending, func(m Message) bool { return m.State == ledger.Settled })
	b.state = c.State
	for l, p := range c.updates {
		l.progress = *p
	}
	for _, f := range c.after {
		f()
	}
	if b.cfg.Publish != nil {
		for _, e := range c.events {
			b.cfg.Publish(e)
		}
	}
	if b.timer != nil {
		b.timer.Stop()
	}
	if !next.IsZero() {
		b.timer = time.AfterFunc(time.Until(next), func() { b.apply(func(*change) {}) })
	}
	return nil
}

func (b *Bus) apply(fn func(*change)) {
	// update logs and stops the bus on commit failure.
	b.update(func(c *change) error { fn(c); return nil })
}

func (c *change) record(id ID, e core.Event) {
	if e.At.IsZero() {
		e.At = c.now
	}
	c.events = append(c.events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)})
}

type Spawn struct {
	Task    string `json:"task" jsonschema:"Self-contained instructions: goal, context, constraints, what to report. The new thread cannot see your conversation."`
	Harness string `json:"harness,omitempty" jsonschema:"claude, codex or a harness instance id. Default: the same as yours."`
	Model   string `json:"model,omitempty" jsonschema:"Model id. Default: the harness default."`
	Effort  string `json:"effort,omitempty" jsonschema:"Reasoning effort, if the harness supports it."`
	Cwd     string `json:"cwd,omitempty" jsonschema:"Working directory. Default: yours."`
	Name    string `json:"name,omitempty" jsonschema:"Short label for people, such as reviewer."`
	Wake    string `json:"wake,omitempty" jsonschema:"each (default): its result wakes you when it arrives. all: one wake when every thread you spawn with wake=all in this turn has finished."`
}

func (b *Bus) Create(from ID, a Spawn, cmd string) (ID, error) {
	id := core.NewThreadID()
	err := b.update(func(c *change) error {
		if strings.TrimSpace(a.Task) == "" {
			return errors.New("task required")
		}
		if a.Wake != "" && a.Wake != "each" && a.Wake != "all" {
			return errors.New("wake must be each or all")
		}
		t := Thread{ID: id, Root: id, Machine: b.db.Machine, Name: a.Name, Model: a.Model, Effort: a.Effort, Cwd: a.Cwd, Instance: a.Harness, State: ledger.Idle, Created: c.now}
		m := Message{From: from, To: id, Text: a.Task, Kind: "task"}
		if from != User {
			p, ok := c.Threads[from]
			if !ok || p.State == ledger.Stopped {
				return errors.New("inactive parent")
			}
			if p.Depth >= 2 {
				return errors.New("thread depth limit reached")
			}
			t.Root = p.Root
			t.Parent = from
			t.Depth = p.Depth + 1
			if t.Instance == "" {
				t.Instance = p.Instance
			}
			if t.Cwd == "" {
				t.Cwd = p.Cwd
			}
			m.NeedsReply = true
			if a.Wake == "all" {
				m.WakeGroup = fmt.Sprintf("%s/%d", from, p.Turn)
			}
		}
		if t.Instance == "" {
			t.Instance = b.cfg.Default
		}
		inst, ok := b.cfg.Instances[t.Instance]
		if !ok {
			return fmt.Errorf("unknown instance %q", t.Instance)
		}
		t.Harness = inst.Harness
		if t.Name == "" {
			t.Name = string(t.Harness)
		}
		t.Name = shorten(t.Name, 100)
		c.Threads[id] = t
		c.store(m)
		c.cmd = cmd
		c.result = id
		return nil
	})
	return id, err
}

type Send struct {
	To         ID             `json:"to" jsonschema:"Thread id (thr_...)."`
	Message    string         `json:"message"`
	NeedsReply bool           `json:"needs_reply,omitempty" jsonschema:"Ask for an answer. The reply wakes you."`
	Urgent     bool           `json:"urgent,omitempty" jsonschema:"Enter its current turn at the next tool boundary instead of waiting until it is idle."`
	ReplyTo    core.MessageID `json:"reply_to,omitempty" jsonschema:"Id of the message you are answering (msg_...)."`
}

func (b *Bus) Send(from ID, a Send, cmd string) (core.MessageID, error) {
	var id core.MessageID
	err := b.update(func(c *change) error {
		if !can(c.State, from, a.To) || c.Threads[from].State == ledger.Stopped {
			return errors.New("unknown or inaccessible thread")
		}
		if len(a.Message) > 256<<10 {
			return errors.New("message exceeds 256 KiB; send a shorter message")
		}
		if strings.TrimSpace(a.Message) == "" {
			return errors.New("message required")
		}
		t := c.Threads[a.To]
		if t.State == ledger.Stopped {
			return errors.New("thread stopped")
		}
		m := Message{From: from, To: a.To, Text: a.Message, NeedsReply: a.NeedsReply, Urgent: a.Urgent, ReplyTo: a.ReplyTo, Kind: "message"}
		if from == User {
			if a.NeedsReply || a.ReplyTo != "" {
				return errors.New("user input cannot set reply fields")
			}
			c.userInput(&t)
			c.Threads[t.ID] = t
		}
		if a.ReplyTo != "" {
			i := slices.IndexFunc(c.Pending, func(q Message) bool {
				return q.ID == a.ReplyTo && q.NeedsReply && q.To == from && q.From == a.To && q.State == ledger.InContext
			})
			if i < 0 {
				return errors.New("no matching open request")
			}
			m.Kind = "reply"
			m.WakeGroup = c.Pending[i].WakeGroup
			c.settle(i, "replied")
		}
		id = c.store(m)
		c.cmd = cmd
		c.result = id
		return nil
	})
	return id, err
}
func (c *change) store(m Message) core.MessageID {
	m.ID = core.NewMessageID()
	m.State = ledger.Stored
	m.StoredAt = c.now
	c.Pending = append(c.Pending, m)
	return m.ID
}
func (c *change) note(to ID, text, group string) core.MessageID {
	return c.store(Message{From: lumi, To: to, Text: text, Kind: "note", WakeGroup: group})
}
func (c *change) settle(i int, outcome string) {
	m := &c.Pending[i]
	m.State = ledger.Settled
	m.Outcome = outcome
	m.SettledAt = c.now
}
func (c *change) userInput(t *Thread) {
	t.Held = false
	t.Problem = ""
	if t.State == ledger.Failed {
		t.State = ledger.Idle
	}
	if t.ID == t.Root {
		t.Wakes, t.Paused = 0, false
	} else {
		c.reset(t.Root)
	}
}
func (c *change) reset(root ID) {
	r := c.Threads[root]
	r.Wakes = 0
	r.Paused = false
	c.Threads[root] = r
}
func (b *Bus) Reset(id ID, cmd string) error {
	return b.update(func(c *change) error {
		t, ok := c.Threads[id]
		if !ok {
			return errors.New("unknown thread")
		}
		c.reset(t.Root)
		c.cmd = cmd
		c.result = true
		return nil
	})
}
func descendant(s ledger.State, id, parent ID) bool {
	for p := s.Threads[id].Parent; p != ""; p = s.Threads[p].Parent {
		if p == parent {
			return true
		}
	}
	return false
}
func (b *Bus) Stop(from, id ID, reason, cmd string) error {
	return b.update(func(c *change) error {
		if _, ok := c.Threads[id]; !ok || from != User && !descendant(c.State, id, from) {
			return errors.New("can only stop descendants")
		}
		for key, t := range c.Threads {
			if key != id && !descendant(c.State, key, id) {
				continue
			}
			t.State = ledger.Stopped
			b.scheduleUnload(c, &t)
			t.Problem = ""
			c.Threads[key] = t
			c.record(key, core.Event{Kind: core.EvNotice, Text: strings.TrimSpace("Stopped. " + reason)})
		}
		c.settleStopped(from)
		c.cmd = cmd
		c.result = true
		return nil
	})
}

func (c *change) settleStopped(by ID) {
	for i, m := range c.Pending {
		if c.Threads[m.To].State != ledger.Stopped || m.State == ledger.Settled {
			continue
		}
		c.settle(i, "stopped")
		if m.NeedsReply && m.From != by && c.Threads[m.From].State != ledger.Stopped {
			c.note(m.From, label(c.Threads[m.To])+" was stopped before it answered.", m.WakeGroup)
		}
	}
}

func can(s ledger.State, from, to ID) bool {
	t, ok := s.Threads[to]
	if !ok {
		return false
	}
	return from == User || from == to || t.Parent == from || s.Threads[from].Parent == to || s.Grants[ledger.Grant{Reader: from, Target: to}]
}

func (c *change) grant(from, to ID, text string) {
	if from == lumi {
		return
	}
	if from != User {
		c.Grants[ledger.Grant{Reader: to, Target: from}] = true
	}
	for _, ref := range core.ThreadRef.FindAllString(text, -1) {
		if can(c.State, from, ID(ref)) {
			c.Grants[ledger.Grant{Reader: to, Target: ID(ref)}] = true
		}
	}
}
func (c *change) ack(i int) {
	m := &c.Pending[i]
	m.State = ledger.InContext
	m.ContextAt = c.now
	c.grant(m.From, m.To, m.Text)
}
func (c *change) complete(id ID, e core.Event, unread bool) {
	waiting := unread || slices.ContainsFunc(c.Pending, func(m Message) bool { return m.From == id && open(m) })
	for i, m := range c.Pending {
		if m.To != id || m.State != ledger.InContext {
			continue
		}
		if !m.NeedsReply {
			c.settle(i, string(e.Outcome))
			continue
		}
		if waiting || e.Outcome != core.OutcomeDone {
			continue
		}
		c.settle(i, "replied")
		if c.Threads[m.From].State != ledger.Stopped {
			c.store(Message{From: id, To: m.From, Text: e.Text, Kind: "reply", ReplyTo: m.ID, WakeGroup: m.WakeGroup})
		}
	}
}
func open(m Message) bool { return m.NeedsReply && m.State != ledger.Settled }

func ordered(s ledger.State) []Thread {
	all := slices.Collect(maps.Values(s.Threads))
	slices.SortFunc(all, func(a, b Thread) int {
		if x := a.Created.Compare(b.Created); x != 0 {
			return x
		}
		return strings.Compare(string(a.ID), string(b.ID))
	})
	return all
}

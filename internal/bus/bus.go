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
	Instances        map[string]core.Instance
	Default          string
	Budget           int
	ArchiveAfterDays int
	IdleUnload       time.Duration // zero disables automatic unloading
	// Open builds the session environment and mounts the per-thread MCP endpoint.
	Open    func(context.Context, Thread) (core.Session, func(), error)
	Publish func(ledger.Record)
	Delta   func(ID, core.Event)
	Clear   func(ID)
}

type Bus struct {
	mu        sync.Mutex
	db        *ledger.DB
	cfg       Config
	ctx       context.Context
	cancel    context.CancelCauseFunc
	workers   sync.WaitGroup
	state     ledger.State
	live      map[ID]*live
	finishing map[ID]chan struct{} // serialize Open with the previous session's Close and cleanup
	timer     *time.Timer
}

// A change is private until Commit succeeds. Effects run after commit.
type change struct {
	ledger.State
	events   []ledger.Record
	after    []func()
	updates  map[*live]*progress
	cmd      string
	result   any
	now      time.Time
	activity map[ID]time.Time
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
	b := &Bus{db: db, cfg: cfg, ctx: ctx, cancel: cancel, state: s, live: make(map[ID]*live), finishing: make(map[ID]chan struct{})}
	err = b.update(func(c *change) error {
		for id, t := range c.Threads {
			clearSession(&t)
			switch t.State {
			case ledger.Running, ledger.Starting:
				t.State = ledger.Idle
				c.record(id, core.Event{Kind: core.EvNotice, Text: "Interrupted by a lumid restart"})
				c.note(id, "Lumi restarted and interrupted your last turn. Continue where you left off.", "")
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

// Persist applies the same stop-on-commit-failure rule to commands that
// write the ledger without changing the scheduler's working set.
func (b *Bus) Persist(write func(*ledger.DB) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.Err(); err != nil {
		return err
	}
	if err := write(b.db); err != nil {
		return b.fatal(err)
	}
	return nil
}

func (b *Bus) Instance(id string) (core.Instance, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	i, ok := b.cfg.Instances[id]
	return i, ok
}

func (b *Bus) counts() map[string]int {
	counts := make(map[string]int)
	for _, t := range b.state.Threads {
		counts[t.Instance]++
	}
	return counts
}

// Configuration returns a snapshot. Instance maps are immutable once installed.
func (b *Bus) Configuration() (Config, map[string]int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cfg, b.counts()
}

// Reconfigure serializes checking instance usage and replacing the file with
// thread creation. Replan immediately, including any outstanding idle timer.
func (b *Bus) Reconfigure(apply func(*Config, map[string]int) error) error {
	return b.update(func(c *change) error {
		cfg := b.cfg
		if err := apply(&cfg, b.counts()); err != nil {
			return err
		}
		b.cfg.Instances, b.cfg.Default = cfg.Instances, cfg.Default
		b.cfg.Budget, b.cfg.IdleUnload, b.cfg.ArchiveAfterDays = cfg.Budget, cfg.IdleUnload, cfg.ArchiveAfterDays
		for id, t := range c.Threads {
			if t.Paused && t.Wakes < cfg.Budget {
				t.Paused = false
				c.Threads[id] = t
			}
		}
		if cfg.IdleUnload == 0 {
			for _, l := range b.live {
				c.edit(l).idleSince = time.Time{}
			}
		}
		return nil
	})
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
	if b.cfg.IdleUnload > 0 {
		next = b.planIdle(c, next)
	}
	for id, at := range c.activity {
		t := c.Threads[id]
		if !at.IsZero() {
			t.Activity = at
			c.Threads[id] = t
		}
		c.reveal(id)
	}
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
	if e.Kind != core.EvUnloaded {
		c.touch(id, e.At)
	}
	r := ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)}
	if e.Kind == core.EvInput {
		r.Markers = e.Markers
	}
	c.events = append(c.events, r)
}

func (c *change) touch(id ID, at time.Time) {
	if c.activity == nil {
		c.activity = make(map[ID]time.Time)
	}
	if _, ok := c.activity[id]; !ok || !at.IsZero() {
		c.activity[id] = at
	}
}

type Spawn struct {
	Task    string `json:"task" jsonschema:"Everything the new thread needs to work on its own: the goal, relevant context and constraints, and what to report back."`
	Harness string `json:"harness,omitempty" jsonschema:"Which agent runs the thread: the id of a configured agent instance. Defaults to your own instance."`
	Model   string `json:"model,omitempty" jsonschema:"Model to use. Defaults to the harness's default model."`
	Effort  string `json:"effort,omitempty" jsonschema:"Reasoning effort, such as low or high, where the model supports it. Defaults to the harness's configured effort."`
	Cwd     string `json:"cwd,omitempty" jsonschema:"Working directory for the thread. Defaults to yours."`
	Name    string `json:"name,omitempty" jsonschema:"A short name shown to the user and to other threads, such as reviewer."`
	Wake    string `json:"wake,omitempty" jsonschema:"When its result wakes you. each (default): as soon as this thread finishes. all: once, with all results together, after every thread you start with wake=all in this turn has finished."`
}

func (b *Bus) Create(from ID, a Spawn, cmd string) (ID, error) {
	return b.create(from, UserSpawn{Spawn: a}, cmd)
}

// Keep the agent-facing Spawn and Send schemas text-only.
type UserSpawn struct {
	Spawn
	Parts      []core.Part     `json:"parts,omitempty"`
	Permission core.Permission `json:"permission,omitempty"`
}

func (b *Bus) CreateUser(a UserSpawn, cmd string) (ID, error) {
	return b.create(User, a, cmd)
}

func (b *Bus) create(from ID, a UserSpawn, cmd string) (ID, error) {
	id := core.NewThreadID()
	err := b.update(func(c *change) error {
		m, err := b.message(c, from, a.Task, a.Parts, "task")
		if err != nil {
			return err
		}
		if err = permission(a.Permission); err != nil {
			return err
		}
		if a.Wake != "" && a.Wake != "each" && a.Wake != "all" {
			return errors.New("wake must be each or all")
		}
		t := Thread{ID: id, Root: id, Machine: b.db.Machine, Name: a.Name, Cwd: a.Cwd, Instance: a.Harness, State: ledger.Idle, Created: c.now, Activity: c.now,
			Settings: core.Settings{Model: a.Model, Effort: a.Effort, Permission: a.Permission}}
		m.To = id
		if from != User {
			p, ok := c.Threads[from]
			if !ok || p.State == ledger.Stopped {
				return errors.New("inactive parent")
			}
			if p.Depth >= 2 {
				return errors.New("Threads at this depth cannot start more threads. Do the work yourself, or say in your report what still needs doing.")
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
			ids := slices.Sorted(maps.Keys(b.cfg.Instances))
			return fmt.Errorf("No agent instance has the id %q. Available instances: %s.", t.Instance, strings.Join(ids, ", "))
		}
		t.Harness = inst.Harness
		if t.Name == "" {
			t.Name = t.Harness.DisplayName()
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
	NeedsReply bool           `json:"needs_reply,omitempty" jsonschema:"Ask the recipient to answer. Its answer is delivered to you and wakes you."`
	Urgent     bool           `json:"urgent,omitempty" jsonschema:"Deliver at the recipient's next tool call instead of after its current turn. Use it when the message should change what the recipient is doing right now. Replies to a task started with wake=all still wait for the rest of the group."`
	ReplyTo    core.MessageID `json:"reply_to,omitempty" jsonschema:"Only for your final answer to a message marked needs-reply, when you want to give it before your turn ends. It settles that message, so your final message is no longer sent back for it. Leave it empty for progress updates or early warnings."`
}

func (b *Bus) Send(from ID, a Send, cmd string) (core.MessageID, error) {
	return b.send(from, UserSend{Send: a}, cmd)
}

type UserSend struct {
	Send
	Parts []core.Part `json:"parts,omitempty"`
}

func (b *Bus) SendUser(a UserSend, cmd string) (core.MessageID, error) {
	return b.send(User, a, cmd)
}

func (b *Bus) send(from ID, a UserSend, cmd string) (core.MessageID, error) {
	var id core.MessageID
	err := b.update(func(c *change) error {
		if !can(c.State, from, a.To) || c.Threads[from].State == ledger.Stopped {
			return errUnreachable
		}
		m, err := b.message(c, from, a.Message, a.Parts, "message")
		if err != nil {
			return err
		}
		t := c.Threads[a.To]
		if t.State == ledger.Stopped {
			return errors.New("That thread has been stopped and can no longer receive messages.")
		}
		m.To, m.NeedsReply, m.Urgent, m.ReplyTo = a.To, a.NeedsReply, a.Urgent, a.ReplyTo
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
				return errors.New("reply_to must be the id of a message from that thread that is still waiting for your answer.")
			}
			m.Kind = "reply"
			m.WakeGroup = c.Pending[i].WakeGroup
			c.replied(i)
			if l := b.live[from]; l != nil && a.To == c.Threads[from].Parent {
				c.edit(l).repliedToParent = true
			}
		}
		id = c.store(m)
		c.cmd = cmd
		c.result = id
		return nil
	})
	return id, err
}
func (c *change) store(m Message) core.MessageID {
	c.touch(m.To, time.Time{})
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

func (c *change) replied(i int) {
	c.settle(i, "replied")
	m := c.Pending[i]
	t := c.Threads[m.To]
	if t.Problem == noReplyProblem {
		t.Problem = ""
	}
	// Settled messages leave Pending. Keep the task ID for later updates.
	if m.Kind == "task" {
		t.AnsweredTask = m.ID
	}
	c.Threads[m.To] = t
}

func (c *change) userInput(t *Thread) {
	t.Held = false
	if t.Problem != noReplyProblem {
		t.Problem = ""
	}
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
			return errors.New("You can only stop threads you started, or threads they started.")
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
			c.note(m.From, label(c.Threads[m.To])+" was stopped before it answered your message.", m.WakeGroup)
		}
	}
}

var errUnreachable = errors.New("No thread you can reach has this id. Call thread_list to see the threads you can reach.")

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
func (c *change) ack(i int, e *core.Event) {
	m := &c.Pending[i]
	if m.From == User {
		e.Text, e.Parts = m.Text, m.Parts
	} else {
		e.Delivered = append(e.Delivered, core.Delivered{
			ID: m.ID, From: m.From, Kind: m.Kind, ReplyTo: m.ReplyTo, Text: m.Text,
		})
	}
	m.State = ledger.InContext
	m.ContextAt = c.now
	c.grant(m.From, m.To, m.Text)
	for _, p := range m.Parts {
		if p.Kind == core.PartThread {
			c.Grants[ledger.Grant{Reader: m.To, Target: ID(p.ID)}] = true
		}
	}
}

const noReplyProblem = "没有产生答复"

func (c *change) requestLabel(m Message) string {
	return fmt.Sprintf("%s from %s", m.ID, label(c.Threads[m.From]))
}

func (c *change) complete(t Thread, e core.Event, p *progress) {
	waiting := p.flush || slices.ContainsFunc(c.Pending, func(m Message) bool { return m.From == t.ID && open(m) })
	blank := strings.TrimSpace(e.Text) == ""
	update := t.AnsweredTask != "" && c.Threads[t.Parent].State != ledger.Stopped && !p.repliedToParent &&
		e.Outcome == core.OutcomeDone && !blank
	var owed []string
	for i, m := range c.Pending {
		if m.To != t.ID {
			continue
		}
		// An open request from the parent will get its own reply, either
		// below or in a later turn. This includes messages still in transit.
		if m.From == t.Parent && open(m) {
			update = false
		}
		if m.State != ledger.InContext {
			continue
		}
		if !m.NeedsReply {
			c.settle(i, string(e.Outcome))
			continue
		}
		if waiting || e.Outcome != core.OutcomeDone {
			continue
		}
		if blank {
			if m.BlankNoted {
				t.Problem = noReplyProblem
				c.Threads[t.ID] = t
			} else {
				c.Pending[i].BlankNoted = true
				owed = append(owed, c.requestLabel(m))
			}
			continue
		}
		c.replied(i)
		if c.Threads[m.From].State != ledger.Stopped {
			c.store(Message{From: t.ID, To: m.From, Text: e.Text, Kind: "reply", ReplyTo: m.ID, WakeGroup: m.WakeGroup})
		}
	}
	if len(owed) > 0 {
		c.note(t.ID, fmt.Sprintf("Your last turn ended without a final message, so nothing was sent to %s. End your next turn with a complete final message; it will be sent as your answer.", strings.Join(owed, "; ")), "")
	}
	if update {
		c.store(Message{From: t.ID, To: t.Parent, Text: e.Text, Kind: "update", ReplyTo: t.AnsweredTask})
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

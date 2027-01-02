// Package bus serializes ledger transitions, never harness or network I/O.
package bus

import (
	"cmp"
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
	List             core.ListFunc
	Title            func(context.Context, core.Instance, string, string) string
	// Open builds the session environment and mounts the per-thread MCP endpoint.
	Open    func(context.Context, Thread) (core.Session, func(), error)
	Publish func(ledger.Record)
	Pending func(ID, *PendingInput)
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
	titles    chan struct{}
	state     ledger.State
	live      map[ID]*live
	views     map[ID]int           // open desktop panes across all connections
	finishing map[ID]chan struct{} // serialize Open with the previous session's Close and cleanup
	timer     *time.Timer
}

// A change is private until Commit succeeds. Effects run after commit.
type change struct {
	ledger.State
	writes   map[ID]Thread
	events   []ledger.Record
	inputs   map[ID]*PendingInput
	after    []func()
	updates  map[*live]*progress
	cmd      string
	result   any
	report   func() any // a result that depends on the committed versions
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
	b := &Bus{db: db, cfg: cfg, titles: make(chan struct{}, 2), ctx: ctx, cancel: cancel, state: s, live: make(map[ID]*live), views: make(map[ID]int), finishing: make(map[ID]chan struct{})}
	err = b.update(func(c *change) error {
		for id, t := range c.Threads {
			clearSession(&t)
			switch t.State {
			case ledger.Starting:
				// The session never accepted work. Its queued messages will
				// start it as usual, without a second recovery turn.
				t.State = ledger.Idle
			case ledger.Running:
				if t.NativeAgent {
					c.interruptAgent(id)
					continue
				}
				t.State = ledger.Idle
				c.record(id, core.Event{Kind: core.EvNotice, Text: "Interrupted by a lumid restart"})
				c.store(Message{From: lumi, To: id, Kind: "resume", Text: "Lumi restarted and interrupted your last turn. Continue where you left off."})
			}
			c.put(t)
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
		if !t.NativeAgent {
			counts[t.Instance]++
		}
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
		for _, t := range c.Threads {
			if t.Paused && t.Wakes < cfg.Budget {
				t.Paused = false
				c.put(t)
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

// Thread values (including their slices) are immutable until replaced.
// Stage only touched records. The library is shared read-only with the
// previous state until SQLite commits, so errors discard all staged changes.
func (c *change) lookup(id ID) (Thread, bool) {
	if t, ok := c.writes[id]; ok {
		return t, true
	}
	t, ok := c.Threads[id]
	return t, ok
}

func (c *change) thread(id ID) Thread {
	t, _ := c.lookup(id)
	return t
}

func (c *change) put(t Thread) { c.writes[t.ID] = t }

// Compare the final state once per commit. Progress may reassert an
// existing pause or rebuild the same warning while a menu is open.
func (c *change) updateTriage(t *Thread, before Thread) {
	// On archive, sort by the time it was put away. On restore, start a
	// fresh idle interval. Neither transition changes session activity.
	if t.Archived != before.Archived {
		t.ArchiveChangedAt = c.now
	}
	failed := t.State == ledger.Failed && before.State != ledger.Failed
	if failed && t.NativeAgent && t.Problem == "" && before.SnoozedUntil != "" {
		// Native transcripts have no separate failure alert. Make the
		// existing reminder due without creating one for every failure.
		t.SnoozedUntil = c.now.Format(time.RFC3339Nano)
	} else if failed || t.Paused && !before.Paused || t.Problem != "" && t.Problem != before.Problem {
		t.SnoozedUntil = ""
	}
	requestsChanged := len(t.Requests) != len(before.Requests) ||
		len(t.Requests) > 0 && !reflect.DeepEqual(t.Requests, before.Requests)
	if failed || requestsChanged || t.Paused != before.Paused || t.Problem != before.Problem ||
		t.SnoozedUntil != before.SnoozedUntil || t.Archived != before.Archived || t.Pinned != before.Pinned || t.Order != before.Order {
		t.TriageVersion = before.TriageVersion + 1
		c.put(*t)
	}
}

// A summary also depends on both ends of open requests and the pause flag
// of its root. Only a change to that flag needs to visit the whole family.
func (c *change) changes(old ledger.State) []Thread {
	var changed []Thread
	check := map[ID]bool{}
	pause := map[ID]bool{}
	renamed := map[ID]bool{}
	for id, t := range c.writes {
		before := old.Threads[id]
		c.updateTriage(&t, before)
		if !reflect.DeepEqual(before, t) {
			changed = append(changed, t)
			check[id] = true
		}
		if before.Name != t.Name {
			renamed[id] = true
		}
		if before.Paused != t.Paused {
			pause[id] = true
		}
	}
	if len(pause) > 0 {
		for id, t := range old.Threads {
			if pause[t.Root] {
				check[id] = true
			}
		}
	}
	// Pending is an append-only copy until settled messages are pruned
	// after commit. An assignment also depends on the other party's name.
	for i := range c.Pending {
		m := &c.Pending[i]
		if i >= len(old.Pending) || m.State != old.Pending[i].State || m.Steer != old.Pending[i].Steer || m.TargetTurn != old.Pending[i].TargetTurn || m.NeedsReply && (renamed[m.From] || renamed[m.To]) {
			check[m.To] = true
			if m.NeedsReply {
				check[m.From] = true
			}
		}
	}
	if len(check) == 0 {
		return changed
	}
	prevWork, work := pendingWork(old.Pending, check), pendingWork(c.Pending, check)
	prev := func(id ID) Thread { return old.Threads[id] }
	for id := range check {
		before := prev(id)
		t := c.thread(id)
		last := pendingInput(prevWork[id].visibleInput(before))
		input := pendingInput(work[id].visibleInput(t))
		// Message bodies and timestamps are immutable. Do not retransmit them
		// for unrelated changes or when a cold session becomes ready.
		if !input.sameMessage(last) {
			if c.inputs == nil {
				c.inputs = make(map[ID]*PendingInput)
			}
			c.inputs[id] = input
		}
		next := summary(t, work[id], c.thread)
		if before.ID == "" || !reflect.DeepEqual(next, summary(before, prevWork[id], prev)) {
			c.events = append(c.events, ledger.Record{Topic: "index", Data: ledger.JSON(next)})
		}
	}
	return changed
}

func (b *Bus) update(fn func(*change) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ctx.Err() != nil {
		return b.Err()
	}
	c := &change{State: ledger.State{
		Threads: b.state.Threads, Pending: slices.Clone(b.state.Pending), Nudges: maps.Clone(b.state.Nudges),
	}, writes: make(map[ID]Thread), now: time.Now().UTC()}
	if err := fn(c); err != nil {
		return err
	}
	c.cancelStaleQuestions()
	c.checkCycles()
	next := b.plan(c)
	if b.cfg.IdleUnload > 0 {
		next = b.planIdle(c, next)
	}
	for id, at := range c.activity {
		t := c.thread(id)
		if !at.IsZero() {
			t.Activity = at
			c.put(t)
		}
		c.reveal(id)
	}
	changed := c.changes(b.state)
	if c.report != nil {
		c.result = c.report()
	}
	if err := b.db.Commit(b.state, c.State, changed, c.events, c.cmd, ledger.JSON(map[string]any{"result": c.result})); err != nil {
		return b.fatal(err)
	}
	for _, t := range changed {
		b.state.Threads[t.ID] = t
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
	if b.cfg.Pending != nil {
		for id, input := range c.inputs {
			b.cfg.Pending(id, input)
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
	// Only a fresh request, a confirmed user decision or an error notice
	// ends a reminder here. A withdrawal or an agent's answer doesn't.
	if e.Kind == core.EvRequest && e.Request != nil ||
		e.Kind == core.EvRequestResolved && e.Resolution != nil && e.Resolution.By == "" ||
		e.Kind == core.EvNotice && e.Error != "" {
		if t := c.thread(id); t.SnoozedUntil != "" {
			t.SnoozedUntil = ""
			c.put(t)
		}
	}
	at := c.appendEvent(id, e)
	// Pair the index with the exact message a reader can see. Usage,
	// tool activity, settings changes and passive restore do not count.
	if e.Kind == core.EvMessage && strings.TrimSpace(e.Text) != "" {
		t := c.thread(id)
		t.ReplyAt = at
		c.put(t)
	}
	if e.Kind == core.EvTurnStarted || e.Kind == core.EvTurnCompleted {
		t := c.thread(id)
		t.TurnAt = at
		c.put(t)
	}
	if e.Kind != core.EvUnloaded && !e.InstanceWide {
		c.touch(id, at)
	}
}

// appendEvent writes history without counting the event as user activity.
func (c *change) appendEvent(id ID, e core.Event) time.Time {
	if e.At.IsZero() {
		e.At = c.now
	}
	r := ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)}
	if e.Kind == core.EvInput || e.Kind == core.EvCompacting {
		r.Markers = e.Markers
	}
	c.events = append(c.events, r)
	return e.At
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
	Harness string `json:"harness,omitempty" jsonschema:"Agent instance ID from thread_models. Defaults to your own instance."`
	Model   string `json:"model,omitempty" jsonschema:"Model ID. Omit for the instance's new-thread default."`
	Effort  string `json:"effort,omitempty" jsonschema:"A reasoning effort supported by that model, as listed by thread_models."`
	Cwd     string `json:"cwd,omitempty" jsonschema:"Working directory for the thread. Defaults to yours."`
	Name    string `json:"name,omitempty" jsonschema:"A short name shown to the user and to other threads, such as reviewer."`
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
		t := Thread{ID: id, Root: id, Machine: b.db.Machine, Name: a.Name, Cwd: a.Cwd, Instance: a.Harness, State: ledger.Idle, Created: c.now, Activity: c.now, TurnAt: c.now,
			Settings: core.Settings{Model: a.Model, Effort: a.Effort, Permission: a.Permission}}
		m.To = id
		if from != User {
			p, ok := c.lookup(from)
			if !ok || p.NativeAgent || p.State == ledger.Stopped {
				return errors.New("inactive parent")
			}
			t.Root = p.Root
			t.Parent = from
			t.Depth = p.Depth + 1
			// Pin the parent's choice at delegation. An unmapped native mode
			// must not fall through to a more permissive instance default.
			t.Permission = cmp.Or(p.Permission, p.Effective.Permission, core.PermissionAsk)
			if permission(t.Permission) != nil {
				t.Permission = core.PermissionAsk
			}
			if t.Instance == "" {
				t.Instance = p.Instance
			}
			if t.Cwd == "" {
				t.Cwd = p.Cwd
			}
			m.NeedsReply = true
		}
		if t.Instance == "" {
			t.Instance = b.cfg.Default
		}
		inst, ok := b.cfg.Instances[t.Instance]
		if !ok {
			return unknownInstance(t.Instance, b.cfg.Instances)
		}
		t.Harness = inst.Harness
		t.Settings = inst.NewSettings(t.Settings)
		if inst.ModelDisabled(t.Model) {
			return fmt.Errorf("model %q is disabled for %s", t.Model, t.Instance)
		}
		if t.Name == "" {
			b.nameThread(c, &t, m)
		}
		t.Name = shorten(t.Name, 100)
		c.put(t)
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
	NeedsReply bool           `json:"needs_reply,omitempty" jsonschema:"Ask for a reply. It will wake you."`
	Steer      bool           `json:"steer,omitempty" jsonschema:"Deliver at the next tool boundary to change what the recipient is doing now."`
	ReplyTo    core.MessageID `json:"reply_to,omitempty" jsonschema:"Message id (msg_...) you are answering. Omit for progress updates."`
}

func (b *Bus) Send(from ID, a Send, cmd string) (core.MessageID, error) {
	return b.send(from, UserSend{Send: a}, cmd)
}

type UserSend struct {
	Send
	Turn  int         `json:"turn,omitempty"` // turn the user saw when steering
	Parts []core.Part `json:"parts,omitempty"`
}

func (b *Bus) SendUser(a UserSend, cmd string) (core.MessageID, error) {
	return b.send(User, a, cmd)
}

// Compact is an explicit action on the conversation shown to the user.
// A stale request must not compact a newer turn or run in a fresh chat.
func (b *Bus) Compact(id ID, turn int, cmd string) error {
	return b.update(func(c *change) error {
		t := c.thread(id)
		if t.NativeAgent || turn < 1 || t.Turn != turn || t.State != ledger.Idle || len(t.Requests) > 0 || t.ActiveAgents > 0 {
			return errors.New("请在当前任务结束后再压缩上下文")
		}
		for _, m := range c.Pending {
			if m.To == id && (m.State == ledger.Stored || m.State == ledger.Delivering) {
				return errors.New("请等消息送达后再压缩上下文")
			}
		}
		c.userInput(&t)
		c.put(t)
		c.store(Message{From: User, To: id, Kind: "compact"})
		c.cmd, c.result = cmd, true
		return nil
	})
}

// RetryInput resumes delivery of the exact saved message shown in the pane.
// Leave the marker and delivery state intact so a lost receipt is checked
// against the native transcript before any resubmission.
func (b *Bus) RetryInput(id ID, message core.MessageID, expected *uint64, cmd string) error {
	return b.update(func(c *change) error {
		t := c.thread(id)
		if t.State != ledger.Failed || expected == nil || t.TriageVersion != *expected {
			return errors.New("会话状态已变化，请确认最新消息")
		}
		work := pendingWork(c.Pending, map[ID]bool{id: true})
		if m := work[id].visibleInput(t); m == nil || m.ID != message {
			return errors.New("这条消息已不再等待投递")
		}
		t.State, t.Problem = ledger.Idle, ""
		c.put(t)
		c.cmd, c.result = cmd, true
		return nil
	})
}

// SteerQueued changes the delivery of an existing user message. Binding
// both ids prevents a delayed click from steering the next message or turn.
func (b *Bus) SteerQueued(id ID, message core.MessageID, turn int, cmd string) error {
	return b.update(func(c *change) error {
		t := c.thread(id)
		if turn < 1 || t.State != ledger.Running || t.Turn != turn {
			return errors.New("turn already ended")
		}
		for i := range c.Pending {
			m := &c.Pending[i]
			if m.ID == message && m.To == id && m.From == User && m.Kind == "message" && m.State == ledger.Stored {
				m.Steer, m.TargetTurn = true, turn
				c.cmd, c.result = cmd, true
				return nil
			}
		}
		return errors.New("message is no longer queued")
	})
}

func (b *Bus) send(from ID, a UserSend, cmd string) (core.MessageID, error) {
	var id core.MessageID
	err := b.update(func(c *change) error {
		if _, ok := c.lookup(a.To); !ok {
			return errors.New("unknown thread")
		}
		if sender, ok := c.lookup(from); from != User && (!ok || sender.NativeAgent || sender.State == ledger.Stopped) {
			return errors.New("inactive sender")
		}
		m, err := b.message(c, from, a.Message, a.Parts, "message")
		if err != nil {
			return err
		}
		t := c.thread(a.To)
		if t.NativeAgent {
			return errNativeAgent
		}
		if t.State == ledger.Stopped {
			return errors.New("That thread has been stopped and can no longer receive messages.")
		}
		if a.NeedsReply && t.State == ledger.Failed {
			return errors.New("that thread failed and needs the user to resume it before it can take on work")
		}
		m.To, m.NeedsReply, m.Steer, m.ReplyTo = a.To, a.NeedsReply, a.Steer, a.ReplyTo
		if from == User {
			m.Steer = a.Steer && a.Turn > 0 && a.Turn == t.Turn
			if a.NeedsReply || a.ReplyTo != "" {
				return errors.New("user input cannot set reply fields")
			}
			if t.Name == "" {
				b.nameThread(c, &t, m)
			}
			if sideQuestion(&t, &m) && *t.PendingIntro == "" {
				intro, err := b.sideContext(t.Fork)
				if err != nil {
					return err
				}
				t.PendingIntro = &intro
			}
			t.SnoozedUntil = ""
			c.userInput(&t)
			c.put(t)
		}
		if a.ReplyTo != "" {
			if err := b.reply(c, from, a.To, a.ReplyTo); err != nil {
				return err
			}
			m.Kind = "reply"
		}
		id = c.store(m)
		if from != User {
			c.record(from, core.Event{Kind: core.EvSent, To: m.To, Text: m.Text, ItemID: string(id)})
		}
		c.cmd = cmd
		c.result = id
		return nil
	})
	return id, err
}
func (c *change) store(m Message) core.MessageID {
	c.touch(m.To, time.Time{})
	m.ID = core.NewMessageID()
	// Pin a steer at enqueue, including agent messages and questions.
	// Another input may still be waiting for its receipt.
	if m.Steer {
		m.TargetTurn = c.thread(m.To).Turn
	}
	m.State = ledger.Stored
	m.StoredAt = c.now
	c.Pending = append(c.Pending, m)
	return m.ID
}
func (c *change) note(to ID, text string) core.MessageID {
	return c.store(Message{From: lumi, To: to, Text: text, Kind: "note"})
}
func (c *change) settle(i int, outcome string) {
	m := &c.Pending[i]
	m.State = ledger.Settled
	m.Outcome = outcome
	m.SettledAt = c.now
}

// Only a delivered message from this recipient can be answered. A second
// reply is a follow-up, even after the original left the working set.
func (b *Bus) reply(c *change, from, to ID, id core.MessageID) error {
	var owed []string
	for i, m := range c.Pending {
		if m.From != to || m.To != from || m.State != ledger.InContext {
			continue
		}
		if m.ID == id {
			if m.NeedsReply {
				c.settle(i, "replied")
			}
			return nil
		}
		if m.NeedsReply {
			owed = append(owed, string(m.ID))
		}
	}
	var received bool
	err := b.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM messages WHERE id=? AND sender=? AND recipient=? AND state='settled' AND data->>'context_seq'>0)`, id, to, from).Scan(&received)
	if err != nil || received {
		return err
	}
	hint := "Omit reply_to to send a new message."
	if len(owed) != 0 {
		hint = "Waiting for your reply: " + strings.Join(owed, ", ") + "."
	}
	return fmt.Errorf("%s isn't a message you received from %s. %s", id, to, hint)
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
	r := c.thread(root)
	r.Wakes = 0
	r.Paused = false
	c.put(r)
}
func (b *Bus) Reset(id ID, cmd string) error {
	return b.update(func(c *change) error {
		t, ok := c.lookup(id)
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
		if _, ok := c.lookup(id); !ok || from != User && !descendant(c.State, id, from) {
			return errors.New("You can only stop threads you started, or threads they started.")
		}
		if c.thread(id).NativeAgent {
			return errNativeAgent
		}
		for key, t := range c.Threads {
			if t.NativeAgent || key != id && !descendant(c.State, key, id) {
				continue
			}
			t.State = ledger.Stopped
			b.scheduleUnload(c, &t)
			t.Problem = ""
			c.put(t)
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
		if m.State == ledger.Settled {
			continue
		}
		if m.NeedsReply && c.thread(m.From).State == ledger.Stopped {
			c.settle(i, "stopped")
			continue
		}
		if c.thread(m.To).State != ledger.Stopped {
			continue
		}
		c.settle(i, "stopped")
		if m.NeedsReply && m.From != by && c.thread(m.From).State != ledger.Stopped {
			c.note(m.From, label(c.thread(m.To))+" was stopped before it answered your message.")
		}
	}
}

// Contacts affect discovery only. Knowing an id is enough to send or read.
func (c *change) remember(t *Thread, id ID) {
	if _, ok := c.lookup(id); ok && id != t.ID && id != t.Parent && !slices.Contains(t.Contacts, id) {
		t.Contacts = append(slices.Clip(t.Contacts), id)
	}
}

func (c *change) ack(i int, e *core.Event, t *Thread) {
	m := &c.Pending[i]
	if m.From == User {
		e.Text, e.Parts, e.Steer, e.SentAt = m.Text, m.Parts, m.Steer, m.StoredAt
		if sideQuestion(t, m) {
			m.SideContext, t.PendingIntro = *t.PendingIntro, nil
		}
		for _, ref := range core.ThreadRef.FindAllString(m.Text, -1) {
			c.remember(t, ID(ref))
		}
		for _, part := range m.Parts {
			if part.Kind == core.PartThread {
				c.remember(t, ID(part.ID))
			}
		}
	} else {
		c.remember(t, m.From)
		e.Delivered = append(e.Delivered, core.Delivered{
			ID: m.ID, From: m.From, Kind: m.Kind, ReplyTo: m.ReplyTo, Text: m.Text, Request: m.Request,
		})
	}
	if m.Kind == "compact" {
		e.Kind = core.EvCompacting
	}
	if m.Kind == "answer" {
		e.AnswerTo = m.Request
	}
	m.State = ledger.InContext
	m.ContextAt = c.now
}

// Turn completion acknowledges ordinary input. Only thread_send(reply_to=…)
// can report the result of a task or answer a request for a reply.
func (c *change) complete(id ID, outcome core.Outcome) {
	for i, m := range c.Pending {
		if m.To == id && m.State == ledger.InContext && !m.NeedsReply {
			c.settle(i, string(outcome))
		}
	}
}

func (c *change) fail(t *Thread, problem string) {
	if t.State != ledger.Failed {
		notified := map[ID]bool{}
		for _, m := range c.Pending {
			if m.To == t.ID && open(m) && m.From != t.ID && !notified[m.From] && c.thread(m.From).State != ledger.Stopped {
				c.note(m.From, fmt.Sprintf("%s failed before replying: %s", label(*t), problem))
				notified[m.From] = true
			}
		}
	}
	t.State, t.Problem = ledger.Failed, problem
}

func open(m Message) bool { return m.NeedsReply && m.State != ledger.Settled }

func ordered(threads map[ID]Thread) []Thread {
	all := slices.Collect(maps.Values(threads))
	slices.SortFunc(all, func(a, b Thread) int {
		if x := a.Created.Compare(b.Created); x != 0 {
			return x
		}
		return strings.Compare(string(a.ID), string(b.ID))
	})
	return all
}

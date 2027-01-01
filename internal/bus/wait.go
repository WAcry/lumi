package bus

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// QueuePreview describes the next unsent user message. The index stays
// bounded even if the queue contains long prompts with attachments.
type QueuePreview struct {
	ID       core.MessageID `json:"id"`
	Text     string         `json:"text"`
	Count    int            `json:"count"`
	Steering bool           `json:"steering,omitempty"`
}

type Summary struct {
	Queue       *QueuePreview `json:"queue,omitempty"`
	NativeAgent bool          `json:"nativeAgent,omitempty"`
	ID          ID            `json:"id"`
	Parent      ID            `json:"parent,omitempty"`
	SideOf      ID            `json:"sideOf,omitempty"`
	CanRevise   bool          `json:"canRevise,omitempty"`
	CanFork     bool          `json:"canFork,omitempty"`
	ForkedFrom  ID            `json:"forkedFrom,omitempty"`
	ForkMode    string        `json:"forkMode,omitempty"`
	ForkSeq     int64         `json:"forkSeq,omitempty"`
	Name        string        `json:"name"`
	Harness     core.Harness  `json:"harness"`
	Model       string        `json:"model"`
	Instance    string        `json:"instance"`
	Cwd         string        `json:"cwd"`
	Activity    time.Time     `json:"activity"`
	TurnAt      time.Time     `json:"turnAt,omitzero"`
	ReplyAt     time.Time     `json:"replyAt,omitzero"`
	Settings    core.Settings `json:"settings"`
	Effective   core.Settings `json:"effective"`
	Pinned      bool          `json:"pinned"`
	Order       int           `json:"order"`
	Archived    bool          `json:"archived"`
	ArchivedAt  time.Time     `json:"archivedAt,omitzero"`
	State       string        `json:"state"`
	Turn        int           `json:"turn"`
	Loaded      bool          `json:"loaded"`
	Status      string        `json:"status"`
	Inbox       []Attention   `json:"inbox,omitempty"`
	// Expired reminders stay visible until the user dismisses them.
	SnoozedUntil  string `json:"snoozedUntil,omitempty"`
	TriageVersion uint64 `json:"triageVersion,omitempty"`
}
type Attention struct {
	Truncated bool          `json:"truncated,omitempty"`
	Thread    ID            `json:"thread"`
	Title     string        `json:"title"`
	Request   *core.Request `json:"request,omitempty"`
}
type Index struct {
	Threads []Summary   `json:"threads"`
	Inbox   []Attention `json:"inbox"`
}

func label(t Thread) string {
	if t.Name == "" {
		return string(t.ID)
	}
	return string(t.ID) + " (" + t.Name + ")"
}
func shorten(text string, limit int) string {
	for i := range text {
		if limit == 0 {
			return text[:i]
		}
		limit--
	}
	return text
}

func model(t Thread) string {
	if t.Effective.Model != "" {
		return t.Effective.Model
	}
	return t.Model
}

// Pending deliveries block a revision. Only assignments contribute
// waiting labels, and only after receipt does the recipient owe a reply.
type threadWork struct {
	pending                   bool
	waiting, owed             []ID
	delivering, first, second *Message
	queued                    int
}

func pendingWork(messages []Message, only map[ID]bool) map[ID]threadWork {
	out := make(map[ID]threadWork)
	for i := range messages {
		m := &messages[i]
		if m.State == ledger.Settled {
			continue
		}
		if m.NeedsReply && (only == nil || only[m.From]) {
			w := out[m.From]
			w.pending = true
			w.waiting = append(w.waiting, m.To)
			out[m.From] = w
		}
		if (m.NeedsReply || m.State != ledger.InContext) && (only == nil || only[m.To]) {
			w := out[m.To]
			w.pending = true
			if m.From == User && (m.Kind == "message" || m.Kind == "task") {
				switch m.State {
				case ledger.Delivering:
					w.delivering = m
				case ledger.Stored:
					if w.first == nil {
						w.first = m
					} else if w.second == nil {
						w.second = m
					}
					w.queued++
				}
			}
			if m.State == ledger.InContext {
				w.owed = append(w.owed, m.From)
			}
			out[m.To] = w
		}
	}
	return out
}

// PendingInput is the user's message at the live tail, awaiting a native
// receipt. Its body belongs only on that thread's subscription, never in
// the global index, the model's context or a fork's history.
type PendingInput struct {
	ID     core.MessageID `json:"id"`
	Text   string         `json:"text"`
	Parts  []core.Part    `json:"parts,omitempty"`
	SentAt time.Time      `json:"sentAt"`
	Steer  bool           `json:"steer,omitempty"`
}

func (w threadWork) visibleInput(t Thread) *Message {
	if w.delivering != nil {
		return w.delivering
	}
	// Opening or recovering a session can take seconds. During an active
	// turn, keep unsent messages in the queue until the scheduler takes one.
	if t.State != ledger.Running && !blocking(t) {
		return w.first
	}
	return nil
}

func (p *PendingInput) sameMessage(other *PendingInput) bool {
	if p == nil || other == nil {
		return p == other
	}
	return p.ID == other.ID && p.Steer == other.Steer
}

func pendingInput(m *Message) *PendingInput {
	if m == nil {
		return nil
	}
	return &PendingInput{ID: m.ID, Text: m.Text, Parts: m.Parts, SentAt: m.StoredAt,
		Steer: m.State == ledger.Delivering && m.Steer}
}

func describe(s ledger.State, t Thread) Summary {
	work := pendingWork(s.Pending, map[ID]bool{t.ID: true})
	return summary(t, work[t.ID], func(id ID) Thread { return s.Threads[id] })
}

func summary(t Thread, work threadWork, get func(ID) Thread) Summary {
	a := Summary{ID: t.ID, Parent: t.Parent, SideOf: t.SideOf, NativeAgent: t.NativeAgent,
		SnoozedUntil: t.SnoozedUntil, TriageVersion: t.TriageVersion,
		CanFork: t.CanFork, CanRevise: canRevise(t, work), Name: t.Name, Harness: t.Harness, Model: model(t), State: t.State, Turn: t.Turn, Loaded: t.Loaded,
		Instance: t.Instance, Cwd: t.Cwd, Activity: t.Activity, TurnAt: t.TurnAt, ReplyAt: t.ReplyAt, Settings: t.Settings, Effective: t.Effective, Pinned: t.Pinned, Order: t.Order, Archived: t.Archived}
	if t.Archived {
		a.ArchivedAt = t.ArchiveChangedAt
	}
	m, count := work.first, work.queued
	if m != nil && m == work.visibleInput(t) {
		m, count = work.second, count-1
	}
	if m != nil {
		a.Queue = &QueuePreview{ID: m.ID, Count: count, Text: shorten(strings.TrimSpace(m.Text), 100),
			Steering: m.Steer && m.TargetTurn == t.Turn}
	}
	if t.Fork != nil {
		a.ForkedFrom, a.ForkSeq, a.ForkMode = t.Fork.Source, t.Fork.Through, t.Fork.Mode
		if a.Name == "" {
			switch {
			case t.SideOf != "":
				a.Name = "新侧聊"
			case t.Fork.Mode == "edit":
				a.Name = "重新编辑"
			default:
				a.Name = "新分支"
			}
		}
	}
	a.Status = map[string]string{ledger.Starting: "starting", ledger.Queued: "queued", ledger.Idle: "idle", ledger.Running: "running", ledger.Stopped: "stopped", ledger.Failed: "failed: " + t.Problem}[t.State]
	if t.State == ledger.Stopped {
		return a
	}
	if t.State == ledger.Idle {
		labels := func(ids []ID) string {
			names := make([]string, len(ids))
			for i, id := range ids {
				names[i] = label(get(id))
			}
			return strings.Join(names, ", ")
		}
		if len(work.waiting) > 0 {
			a.Status = "waiting for " + labels(work.waiting)
		} else if len(work.owed) > 0 {
			a.Status = "owes a reply to " + labels(work.owed)
		}
		if t.Held {
			a.Status = "interrupted by the user"
		}
	}
	alert := func(title string) { a.Status = title; a.Inbox = append(a.Inbox, Attention{Thread: t.ID, Title: title}) }
	if get(t.Root).Paused {
		a.Status = "paused: automatic wake budget used up"
		if t.ID == t.Root {
			alert(a.Status)
		}
	}
	if t.Problem != "" {
		if t.State == ledger.Failed {
			alert("failed: " + t.Problem)
		} else {
			alert(t.Problem)
		}
	}
	for _, q := range t.Requests {
		q.ID = string(t.ID) + "/" + q.ID
		titleLen, detailLen := len(q.Title), len(q.Detail)
		q.Title = shorten(q.Title, 160)
		q.Detail = shorten(q.Detail, 1024)
		title := "waiting for user approval: " + q.Title
		if q.Kind == core.RequestQuestion {
			title = "needs an answer: " + q.Title
			if q.Async {
				title = a.Status + ", open question: " + q.Title
			}
		}
		a.Status = title
		a.Inbox = append(a.Inbox, Attention{Thread: t.ID, Title: title, Request: &q, Truncated: len(q.Title) != titleLen || len(q.Detail) != detailLen})
	}
	return a
}

// ThreadCount lets the connection status query skip sorting and describing
// every session a second time during initial subscription.
func (b *Bus) ThreadCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.state.Threads)
}

func (b *Bus) Index() Index {
	b.mu.Lock()
	defer b.mu.Unlock()
	return index(b.state)
}
func index(s ledger.State) Index {
	x := Index{Threads: []Summary{}, Inbox: []Attention{}}
	work := pendingWork(s.Pending, nil)
	for _, t := range ordered(s.Threads) {
		a := summary(t, work[t.ID], func(id ID) Thread { return s.Threads[id] })
		x.Threads = append(x.Threads, a)
		x.Inbox = append(x.Inbox, a.Inbox...)
	}
	return x
}
func (b *Bus) List(from ID) []Summary {
	b.mu.Lock()
	defer b.mu.Unlock()
	self, ok := b.state.Threads[from]
	if !ok {
		return nil
	}
	known := make(map[ID]bool, len(self.Contacts))
	for _, id := range self.Contacts {
		known[id] = true
	}
	related := make(map[ID]Thread, len(known))
	for id, t := range b.state.Threads {
		if id != from && (t.Parent == from && !t.NativeAgent || self.Parent == id || known[id]) {
			related[id] = t
		}
	}
	var out []Summary
	work := pendingWork(b.state.Pending, nil)
	for _, t := range ordered(related) {
		a := summary(t, work[t.ID], func(id ID) Thread { return b.state.Threads[id] })
		a.Inbox = nil
		out = append(out, a)
	}
	return out
}

const cycleProblem = "threads are waiting on each other"

func (c *change) checkCycles() {
	idle := map[ID]bool{}
	// A thread can only participate in a cycle while it is an endpoint
	// of an assignment. Settled messages are retained until commit, so
	// this also clears the warning on the event that breaks the cycle.
	for _, m := range c.Pending {
		if !m.NeedsReply {
			continue
		}
		for _, id := range []ID{m.From, m.To} {
			t := c.thread(id)
			if t.Problem == cycleProblem {
				t.Problem = ""
				c.put(t)
			}
			if t.State == ledger.Idle && !t.Held && len(t.Requests) == 0 && t.ActiveAgents == 0 {
				idle[id] = true
			}
		}
	}
	cycles := c.components(idle)
	for key, members := range cycles {
		c.nudge(key, members)
	}
	for key := range c.Nudges {
		if cycles[key] != nil {
			continue
		}
		// Running the nudge temporarily takes a member out of the idle graph.
		// Forget it only when the requests no longer connect these members.
		members := map[ID]bool{}
		for _, id := range strings.Split(key, ",") {
			members[ID(id)] = true
		}
		if c.components(members)[key] == nil {
			delete(c.Nudges, key)
		}
	}
}

// Tarjan's algorithm on requests that have reached both eligible endpoints.
func (c *change) components(eligible map[ID]bool) map[string]map[ID]bool {
	edges := map[ID][]ID{}
	for _, m := range c.Pending {
		if m.NeedsReply && m.State == ledger.InContext && eligible[m.From] && eligible[m.To] {
			edges[m.From] = append(edges[m.From], m.To)
		}
	}
	cycles := map[string]map[ID]bool{}
	index, low := map[ID]int{}, map[ID]int{}
	active := map[ID]bool{}
	var stack []ID
	var visit func(ID)
	visit = func(v ID) {
		index[v] = len(index) + 1
		low[v] = index[v]
		active[v] = true
		stack = append(stack, v)
		for _, w := range edges[v] {
			if index[w] == 0 {
				visit(w)
				low[v] = min(low[v], low[w])
			} else if active[w] {
				low[v] = min(low[v], index[w])
			}
		}
		if low[v] != index[v] {
			return
		}
		var ids []string
		members := map[ID]bool{}
		for {
			w := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			delete(active, w)
			ids = append(ids, string(w))
			members[w] = true
			if w == v {
				break
			}
		}
		if len(ids) > 1 || slices.Contains(edges[v], v) {
			slices.Sort(ids)
			cycles[strings.Join(ids, ",")] = members
		}
	}
	for id := range edges {
		if index[id] == 0 {
			visit(id)
		}
	}
	return cycles
}

func (c *change) nudge(key string, members map[ID]bool) {
	// Pending is in creation order. Keep the first outgoing request for
	// depth ties, and give the selected thread an actual incoming request.
	var target ID
	owed := map[ID]Message{}
	for _, m := range c.Pending {
		if !m.NeedsReply || m.State != ledger.InContext || !members[m.From] || !members[m.To] {
			continue
		}
		if target == "" || c.thread(m.From).Depth < c.thread(target).Depth {
			target = m.From
		}
		if owed[m.To].ID == "" {
			owed[m.To] = m
		}
	}
	if n := c.Nudges[key]; n != "" {
		if slices.ContainsFunc(c.Pending, func(m Message) bool { return m.ID == n && m.State != ledger.Settled }) {
			return
		}
		t := c.thread(target)
		t.Problem = cycleProblem
		c.put(t)
		return
	}
	q := owed[target]
	c.Nudges[key] = c.note(target, fmt.Sprintf("Circular wait. %s is waiting for your answer to %s.", label(c.thread(q.From)), q.ID))
}

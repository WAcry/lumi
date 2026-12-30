package bus

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type Summary struct {
	ID        ID            `json:"id"`
	Parent    ID            `json:"parent,omitempty"`
	Name      string        `json:"name"`
	Harness   core.Harness  `json:"harness"`
	Model     string        `json:"model"`
	Instance  string        `json:"instance"`
	Cwd       string        `json:"cwd"`
	Activity  time.Time     `json:"activity"`
	Settings  core.Settings `json:"settings"`
	Effective core.Settings `json:"effective"`
	Pinned    bool          `json:"pinned"`
	Order     int           `json:"order"`
	Archived  bool          `json:"archived"`
	State     string        `json:"state"`
	Turn      int           `json:"turn"`
	Loaded    bool          `json:"loaded"`
	Status    string        `json:"status"`
	Inbox     []Attention   `json:"inbox,omitempty"`
}
type Attention struct {
	Thread  ID            `json:"thread"`
	Title   string        `json:"title"`
	Request *core.Request `json:"request,omitempty"`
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

func describe(s ledger.State, t Thread) Summary {
	a := Summary{ID: t.ID, Parent: t.Parent, Name: t.Name, Harness: t.Harness, Model: model(t), State: t.State, Turn: t.Turn, Loaded: t.Loaded,
		Instance: t.Instance, Cwd: t.Cwd, Activity: t.Activity, Settings: t.Settings, Effective: t.Effective, Pinned: t.Pinned, Order: t.Order, Archived: t.Archived}
	a.Status = map[string]string{ledger.Starting: "starting", ledger.Queued: "queued", ledger.Idle: "idle", ledger.Running: "running", ledger.Stopped: "stopped", ledger.Failed: "failed: " + t.Problem}[t.State]
	if t.State == ledger.Stopped {
		return a
	}
	if t.State == ledger.Idle {
		var targets []string
		for _, m := range s.Pending {
			if m.From == t.ID && open(m) {
				targets = append(targets, label(s.Threads[m.To]))
			}
		}
		if len(targets) > 0 {
			a.Status = "waiting for " + strings.Join(targets, ", ")
		}
		if t.Held {
			a.Status = "interrupted by the user"
		}
	}
	alert := func(title string) { a.Status = title; a.Inbox = append(a.Inbox, Attention{Thread: t.ID, Title: title}) }
	if s.Threads[t.Root].Paused {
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
	if t.Blocked {
		alert("needs the user in its terminal")
	}
	for _, q := range t.Requests {
		q.ID = string(t.ID) + "/" + q.ID
		q.Title = shorten(q.Title, 160)
		q.Detail = shorten(q.Detail, 1024)
		title := "needs approval: " + q.Title
		if q.Kind == core.RequestQuestion {
			title = "needs an answer: " + q.Title
		}
		a.Status = title
		a.Inbox = append(a.Inbox, Attention{t.ID, title, &q})
	}
	return a
}
func (b *Bus) Index() Index {
	b.mu.Lock()
	defer b.mu.Unlock()
	return index(b.state)
}
func index(s ledger.State) Index {
	x := Index{Threads: []Summary{}, Inbox: []Attention{}}
	for _, t := range ordered(s) {
		a := describe(s, t)
		x.Threads = append(x.Threads, a)
		x.Inbox = append(x.Inbox, a.Inbox...)
	}
	return x
}
func (b *Bus) List(from ID) []Summary {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []Summary
	for _, t := range ordered(b.state) {
		if t.ID != from && can(b.state, from, t.ID) {
			a := describe(b.state, t)
			a.Inbox = nil
			out = append(out, a)
		}
	}
	return out
}

const cycleProblem = "threads are waiting on each other"

func (c *change) checkCycles() {
	idle := map[ID]bool{}
	for id, t := range c.Threads {
		if t.Problem == cycleProblem {
			t.Problem = ""
			c.Threads[id] = t
		}
		if t.State == ledger.Idle && !t.Held && !t.Blocked && len(t.Requests) == 0 {
			idle[id] = true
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
		if target == "" || c.Threads[m.From].Depth < c.Threads[target].Depth {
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
		t := c.Threads[target]
		t.Problem = cycleProblem
		c.Threads[target] = t
		return
	}
	q := owed[target]
	c.Nudges[key] = c.note(target, fmt.Sprintf("Threads are waiting on each other in a cycle. %s is waiting for your answer to %s. Answer it now with thread_send and reply_to=%s, even if your own work is not finished.", label(c.Threads[q.From]), q.ID, q.ID), "")
}

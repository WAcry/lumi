package bus

import (
	"fmt"
	"slices"
	"strings"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type Summary struct {
	ID      ID           `json:"id"`
	Parent  ID           `json:"parent,omitempty"`
	Name    string       `json:"name"`
	Harness core.Harness `json:"harness"`
	Model   string       `json:"model"`
	State   string       `json:"state"`
	Loaded  bool         `json:"loaded"`
	Status  string       `json:"status"`
	Inbox   []Attention  `json:"inbox,omitempty"`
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

func label(t Thread) string { return string(t.ID) + "（" + t.Name + "）" }
func describe(s ledger.State, t Thread) Summary {
	a := Summary{ID: t.ID, Parent: t.Parent, Name: t.Name, Harness: t.Harness, Model: t.Model, State: t.State, Loaded: t.Loaded}
	a.Status = map[string]string{ledger.Starting: "启动中", ledger.Queued: "排队中", ledger.Idle: "空闲", ledger.Running: "运行中", ledger.Stopped: "已停止", ledger.Failed: "出错：" + t.Problem}[t.State]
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
			a.Status = "在等 " + strings.Join(targets, "、")
		}
		if t.Held {
			a.Status = "已中断，等你发消息"
		}
	}
	alert := func(title string) { a.Status = title; a.Inbox = append(a.Inbox, Attention{Thread: t.ID, Title: title}) }
	if s.Threads[t.Root].Paused {
		a.Status = "已暂停：自动唤醒次数用完"
		if t.ID == t.Root {
			alert(a.Status)
		}
	}
	if t.Problem != "" {
		if t.State == ledger.Failed {
			alert("出错：" + t.Problem)
		} else {
			alert(t.Problem)
		}
	}
	if t.Blocked {
		alert("等你处理原生终端")
	}
	for _, q := range t.Requests {
		q.ID = string(t.ID) + "/" + q.ID
		title := "等你批准：" + q.Title
		if q.Kind == core.RequestQuestion {
			title = "等你回答：" + q.Title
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

// DFS follows open requests in creation order. A request to the user (approval,
// question, trust) already goes directly to the inbox; never nudge that cycle.
func (c *change) checkCycles() {
	edges := map[ID][]Message{}
	for id, t := range c.Threads {
		if t.Problem == cycleProblem {
			t.Problem = ""
			c.Threads[id] = t
		}
		if len(t.Requests) > 0 || t.Blocked {
			edges[id] = append(edges[id], Message{From: id, To: User})
		}
	}
	for _, m := range c.Pending {
		if open(m) {
			edges[m.From] = append(edges[m.From], m)
		}
	}
	visited := map[ID]bool{}
	active := map[ID]int{}
	seen := map[string]bool{}
	var path []Message
	var visit func(ID)
	visit = func(id ID) {
		if id == User {
			return
		} // human decisions always go to the inbox
		visited[id] = true
		active[id] = len(path)
		for _, m := range edges[id] {
			path = append(path, m)
			if start, ok := active[m.To]; ok {
				ring := path[start:]
				ids := make([]string, len(ring))
				for i, edge := range ring {
					ids[i] = string(edge.From)
				}
				slices.Sort(ids)
				key := strings.Join(ids, ",")
				if !seen[key] {
					seen[key] = true
					c.cycle(key, ring)
				}
			} else if !visited[m.To] {
				visit(m.To)
			}
			path = path[:len(path)-1]
		}
		delete(active, id)
	}
	for _, t := range ordered(c.State) {
		if !visited[t.ID] {
			visit(t.ID)
		}
	}
	for key := range c.Nudges {
		if !seen[key] {
			delete(c.Nudges, key)
		}
	}
}

const cycleProblem = "等你处理：线程循环等待"

func (c *change) cycle(key string, ring []Message) {
	first := 0
	for i, m := range ring {
		t := c.Threads[m.From]
		if t.State != ledger.Idle || m.State != ledger.InContext || t.Held || t.Blocked || len(t.Requests) > 0 {
			return
		}
		best := ring[first]
		if d := c.Threads[best.From].Depth; t.Depth < d || t.Depth == d && m.StoredAt.Before(best.StoredAt) {
			first = i
		}
	}
	owed := ring[(first+len(ring)-1)%len(ring)]
	t := c.Threads[owed.To]
	if n := c.Nudges[key]; n != "" {
		if slices.ContainsFunc(c.Pending, func(m Message) bool { return m.ID == n && m.State != ledger.Settled }) {
			return
		}
		t.Problem = cycleProblem
		c.Threads[t.ID] = t
		return
	}
	c.Nudges[key] = c.note(t.ID, fmt.Sprintf("循环等待。%s 在等你，回复时用 reply_to=%s。", label(c.Threads[owed.From]), owed.ID), "")
}

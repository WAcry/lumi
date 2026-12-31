package proto

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
)

func TestPendingInputFollowsTheLiveSubscription(t *testing.T) {
	opened := make(chan *fake.Session, 1)
	s := setupWithSession(t, func(session *fake.Session) core.Session {
		opened <- session
		return session
	})
	parts := []core.Part{{Kind: core.PartSkill, Name: "audit"}, {Kind: core.PartText, Text: " 先检查这里"}}
	id, err := s.Bus.CreateUser(bus.UserSpawn{Parts: parts}, "")
	must(t, err)
	topic := "thread/" + string(id)
	watch := func(since *int64) *Client {
		c := connect(t, s)
		gen := int64(1)
		must(t, c.send(control(Packet{T: "sub", Topic: topic, Tail: 500, IncludePending: true, Since: since, Gen: &gen})))
		return c
	}
	pending := func(c *Client) *bus.PendingInput {
		t.Helper()
		p := next(t, c)
		if p.T != "pending" || p.Topic != topic || p.Seq != 0 {
			t.Fatalf("expected pending input, got %s @%d", p.T, p.Seq)
		}
		var input *bus.PendingInput
		must(t, json.Unmarshal(p.Data, &input))
		return input
	}
	event := func(c *Client, kind core.EventKind, seq int64) core.Event {
		t.Helper()
		p := next(t, c)
		var ev core.Event
		if p.T != "ev" || p.Seq != seq || json.Unmarshal(p.Ev, &ev) != nil || ev.Kind != kind {
			t.Fatalf("want %s @%d, got %s %s @%d", kind, seq, p.T, ev.Kind, p.Seq)
		}
		return ev
	}

	// The user has finished composing. The client hasn't even initialized.
	c := watch(nil)
	if p := next(t, c); p.T != "snapshot" || p.Seq != 0 || string(p.Data) != "[]" {
		t.Fatal("unconfirmed input entered history", p)
	}
	first := pending(c)
	if first == nil || first.ID == "" || first.Text != "$audit 先检查这里" || !slices.Equal(first.Parts, parts) || first.SentAt.IsZero() || first.Steer {
		t.Fatal(first)
	}
	second, err := s.Bus.Send(bus.User, bus.Send{To: id, Message: "再看一下"}, "")
	must(t, err)
	if q := s.Bus.Index().Threads[0].Queue; q == nil || q.ID != second || q.Count != 1 {
		t.Fatal("the pending message must not also appear as queued", q)
	}
	session := <-opened
	session.Emit(core.Event{Kind: core.EvReady})
	event(c, core.EvReady, 1)
	in := <-session.Inputs
	if !slices.Equal(in.Markers, []core.MessageID{first.ID}) {
		t.Fatal(in.Markers)
	}
	cursor := int64(1)
	again := watch(&cursor)
	if got := pending(again); got == nil || got.ID != first.ID || !got.SentAt.Equal(first.SentAt) {
		t.Fatal("lost pending body across reconnect", got)
	}
	session.Emit(core.Event{Kind: core.EvInput, Origin: in.Origin, Markers: in.Markers})
	for _, client := range []*Client{c, again} {
		ev := event(client, core.EvInput, 2)
		if !slices.Equal(ev.Markers, in.Markers) || !slices.Equal(ev.Parts, parts) || !first.SentAt.Equal(ev.SentAt) || pending(client) != nil {
			t.Fatal("receipt did not replace pending message", ev)
		}
	}
	// A reconnect with no missing history must still clear stale pending state.
	cursor = 2
	if got := pending(watch(&cursor)); got != nil {
		t.Fatal(got)
	}
	session.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "first"})
	event(c, core.EvTurnStarted, 3)
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, TurnID: "first"})
	event(c, core.EvTurnCompleted, 4)
	if got := pending(c); got == nil || got.ID != second || got.Steer {
		t.Fatal("queued message missing after turn boundary", got)
	}
	if q := s.Bus.Index().Threads[0].Queue; q != nil {
		t.Fatal(q)
	}
}

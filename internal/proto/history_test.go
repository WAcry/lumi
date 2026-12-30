package proto

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"testing/synctest"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestTailAndPage(t *testing.T) {
	s := setup(t)
	id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "history"}, "")
	must(t, err)
	topic := "thread/" + string(id)
	c := connect(t, s)
	sub := func(n int64) Packet {
		must(t, c.send(control(Packet{T: "sub", Topic: topic, Tail: n})))
		return next(t, c)
	}
	if p := sub(1); p.T != "snapshot" || p.Seq != 0 || string(p.Data) != "[]" {
		t.Fatal(p)
	}
	if p := sub(-1); p.Error == nil {
		t.Fatal("accepted negative tail")
	}
	records := make([]ledger.Record, 262)
	for i := range records {
		records[i] = ledger.Record{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvMessage, Offset: i + 1})}
	}
	must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, records, "", nil))
	for _, tc := range []struct{ tail, first int64 }{{1, 262}, {5, 258}, {257, 6}, {500, 1}} {
		want := tc.first
		for p := sub(tc.tail); ; p = next(t, c) {
			var data []core.Event
			must(t, json.Unmarshal(p.Data, &data))
			if p.T != "snapshot" || p.First != want || len(data) == 0 {
				t.Fatal(tc, p.T, p.First, want)
			}
			for _, e := range data {
				if int64(e.Offset) != want {
					t.Fatal(e.Offset, want)
				}
				want++
			}
			if p.Seq != want-1 {
				t.Fatal("bad snapshot cursor", p.Seq, want)
			}
			if !p.More {
				break
			}
		}
		if want != 263 {
			t.Fatal("incomplete tail", want)
		}
	}
	must(t, s.Bus.Stop(bus.User, id, "done", ""))
	if p := next(t, c); p.T != "ev" || p.Seq != 263 {
		t.Fatal("live gap", p)
	}
	for _, tc := range []struct{ before, limit, first, seq int }{{1, 5, 0, 0}, {2, 500, 1, 1}, {100, 3, 97, 99}, {500, 1, 263, 263}, {264, 500, 1, 263}} {
		var h History
		must(t, c.CallID("page", "thread.page", CommandArgs{Thread: id, Before: int64(tc.before), Limit: tc.limit}, &h))
		if int(h.First) != tc.first || int(h.Seq) != tc.seq || h.Events == nil {
			t.Fatal(tc, h.First, h.Seq)
		}
		for i, raw := range h.Events {
			var e core.Event
			must(t, json.Unmarshal(raw, &e))
			if e.Kind == core.EvMessage && e.Offset != tc.first+i {
				t.Fatal("history gap", i, e.Offset)
			}
		}
	}
	if cached, err := s.DB.Command("page"); err != nil || cached != nil {
		t.Fatal("cached page", err)
	}
	if err := c.Call("thread.page", CommandArgs{Thread: id, Before: 1}, nil); err == nil {
		t.Fatal("zero limit")
	}
}

func TestAroundAndFrameBudget(t *testing.T) {
	s, start := sessions(t)
	session := start(nil)
	id := session.Spec.Thread
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	c := connect(t, s)
	var msg core.MessageID
	parts := []core.Part{{Kind: core.PartCommand, Name: "compact"}}
	must(t, c.Call("thread.send", map[string]any{"to": id, "parts": parts}, &msg))
	in := <-session.Inputs
	args := CommandArgs{Thread: id, Message: msg, Limit: 3}
	if err := c.CallID("around", "thread.around", args, nil); err == nil {
		t.Fatal("pending message found")
	}
	session.Emit(core.Event{Kind: core.EvTurnStarted})
	session.Emit(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Markers: in.Markers})
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	for _, limit := range []int{1, 3, 500} {
		args.Limit = limit
		var h History
		must(t, c.CallID("around", "thread.around", args, &h))
		if h.Anchor != 6 || int64(len(h.Events)) != h.Seq-h.First+1 || len(h.Events) != min(limit, 7) {
			t.Fatal(h)
		}
		if !bytes.Contains(h.Events[h.Anchor-h.First], []byte(`"parts":[{"kind":"command","name":"compact"}]`)) {
			t.Fatal(string(h.Events[h.Anchor-h.First]))
		}
	}
	if cached, err := s.DB.Command("around"); err != nil || cached != nil {
		t.Fatal("cached around", err)
	}
	topic := "thread/" + string(id)
	for _, n := range []int{600000, 600000, MaxFrame + 1} {
		session.Emit(core.Event{Kind: core.EvMessage, Text: strings.Repeat("y", n)})
	}
	waitFor(t, func() bool { _, last, _ := s.DB.Bounds(topic); return last == 10 })
	var h History
	must(t, c.Call("thread.page", CommandArgs{Thread: id, Before: 11, Limit: 10}, &h))
	if h.First != 10 || len(h.Events) != 1 || !bytes.Contains(h.Events[0], []byte(`"truncated":true`)) {
		t.Fatal(h.First, h.Seq)
	}
	must(t, c.Call("thread.page", CommandArgs{Thread: id, Before: h.First, Limit: 10}, &h))
	if h.First != 9 || h.Seq != 9 {
		t.Fatal(h.First, h.Seq)
	}
	must(t, c.Call("thread.around", args, &h))
	if h.Anchor != 6 || h.Seq != 8 || h.First != 1 {
		t.Fatal(h.First, h.Anchor, h.Seq)
	}
	args.Message = core.NewMessageID()
	if err := c.Call("thread.around", args, nil); err == nil {
		t.Fatal("unknown message accepted")
	}
}

func TestUnsubscribe(t *testing.T) {
	s := setup(t)
	a, err := s.Bus.Create(bus.User, bus.Spawn{Task: "a"}, "")
	must(t, err)
	b, err := s.Bus.Create(bus.User, bus.Spawn{Task: "b"}, "")
	must(t, err)
	c := connect(t, s)
	for _, id := range []core.ThreadID{a, b} {
		must(t, c.send(control(Packet{T: "sub", Topic: "thread/" + string(id), Tail: 10})))
		if p := next(t, c); p.T != "snapshot" {
			t.Fatal(p)
		}
	}
	must(t, c.send(control(Packet{T: "unsub", Topic: "thread/" + string(a)})))
	must(t, c.send(control(Packet{T: "unsub", Topic: "thread/never"})))
	must(t, s.Bus.Stop(bus.User, a, "done", ""))
	must(t, s.Bus.Stop(bus.User, b, "done", ""))
	// The connection stays open and only b's event arrives.
	if p := next(t, c); p.T != "ev" || p.Topic != "thread/"+string(b) {
		t.Fatal("unsubscribed topic still delivered", p.Topic)
	}
}

func TestResubscribeDuringSnapshot(t *testing.T) {
	for _, mode := range []string{"unsub", "replace"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := setup(t)
				id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "history"}, "")
				must(t, err)
				topic := "thread/" + string(id)
				data := ledger.JSON(core.Event{Kind: core.EvMessage, Text: strings.Repeat("x", 3800)})
				records := make([]ledger.Record, 256)
				for i := range records {
					records[i] = ledger.Record{Topic: topic, Data: data}
				}
				must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, records, "", nil))
				c := connect(t, s)
				must(t, c.Subscribe(topic, nil))
				if mode == "unsub" {
					must(t, c.send(control(Packet{T: "unsub", Topic: topic})))
				}
				must(t, c.send(control(Packet{T: "sub", Topic: topic, Tail: 1})))
				// Let both producers finish their snapshot work before checking the wire.
				synctest.Wait()
				p := next(t, c)
				if p.T == "snapshot" && p.First == 1 {
					// The old frame may already have been queued before cancellation.
					p = next(t, c)
				}
				if p.T != "snapshot" || p.First != 256 || p.Seq != 256 || p.More {
					t.Fatal("expected tail snapshot", p.T, p.First, p.Seq)
				}
				if len(c.frames) != 0 {
					p = next(t, c)
					t.Fatal("late frame after tail snapshot", p.T, p.First, p.Seq)
				}
			})
		})
	}
}

func TestReplaceWhileResetBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := setup(t)
		conn := pipe(t, s)
		hello(t, conn)
		sub := control(Packet{T: "sub", Topic: "index"})
		must(t, WriteFrame(conn, sub))
		_, err := ReadFrame(conn)
		must(t, err)
		// Stop reading. First fill the writer queue, then overflow the live
		// queue so the producer is waiting for room to send a reset.
		for i := range 100 {
			s.Publish(ledger.Record{Topic: "index", Seq: int64(i + 1), Data: ledger.JSON(i)})
			synctest.Wait()
		}
		must(t, WriteFrame(conn, sub))
		// The reader must still accept another frame before we drain the pipe.
		must(t, WriteFrame(conn, control(Packet{T: "pong"})))
		for {
			f, err := ReadFrame(conn)
			must(t, err)
			var p Packet
			must(t, json.Unmarshal(f.Data, &p))
			if p.T == "snapshot" {
				break
			}
			if p.T != "ev" {
				t.Fatal("unexpected frame before new snapshot", p.T)
			}
		}
	})
}

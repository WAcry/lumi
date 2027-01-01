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
	var gen int64
	sub := func(n int64) Packet {
		gen++
		must(t, c.send(control(Packet{T: "sub", Topic: topic, Tail: n, Gen: &gen})))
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

func TestThreadPreviewReadOnly(t *testing.T) {
	s := setup(t)
	id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "still queued"}, "")
	must(t, err)
	c := connect(t, s)
	preview := func(thread core.ThreadID, want string) {
		t.Helper()
		var got json.RawMessage
		must(t, c.CallID("preview", "thread.preview", CommandArgs{Thread: thread}, &got))
		if string(got) != want {
			t.Fatalf("preview: got %s, want %s", got, want)
		}
	}
	preview(id, `{}`)
	topic := "thread/" + string(id)
	must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, []ledger.Record{
		{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "delivered"})},
		{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvMessage, Text: "answer"})},
		{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, ForkSession: "s", ForkPoint: "p"})},
	}, "", nil))
	preview(id, `{"user":"delivered","assistant":"answer"}`)
	fork, err := s.Bus.Fork(id, bus.Fork{Seq: 3}, "")
	must(t, err)
	preview(fork, `{}`)
	th, session, err := s.Bus.Lookup(fork)
	must(t, err)
	if th.Loaded || session != nil {
		t.Fatal("preview opened a fork")
	}
	if cached, err := s.DB.Command("preview"); err != nil || cached != nil {
		t.Fatal("cached preview", err)
	}
	for _, unknown := range []core.ThreadID{"", "missing"} {
		if c.Call("thread.preview", CommandArgs{Thread: unknown}, nil) == nil {
			t.Fatal("accepted unknown thread", unknown)
		}
	}
}

func TestAroundAndFrameBudget(t *testing.T) {
	s, start := sessions(t)
	session := start()
	id := session.Spec.Thread
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
	c := connect(t, s)
	var msg core.MessageID
	parts := []core.Part{{Kind: core.PartSkill, Name: "audit"}}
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
		if !bytes.Contains(h.Events[h.Anchor-h.First], []byte(`"parts":[{"kind":"skill","name":"audit"}]`)) {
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

func TestAdjacentUserMessage(t *testing.T) {
	s := setup(t)
	id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "not delivered"}, "")
	must(t, err)
	var events []ledger.Record
	for _, e := range []core.Event{
		{Kind: core.EvInput, Origin: core.OriginAgent, Delivered: []core.Delivered{{From: "parent", Kind: "task", Text: "assignment"}}},
		{Kind: core.EvInput, Origin: core.OriginUser, Parts: []core.Part{{Kind: core.PartImage}}},
		{Kind: core.EvInput, Origin: core.OriginUser, AnswerTo: "question", Text: "already shown on a card"},
		{Kind: core.EvRequestResolved, Origin: core.OriginUser},
		{Kind: core.EvInput, Origin: core.OriginLumi, Text: "resume"},
		{Kind: core.EvInput, Origin: core.OriginAgent, Delivered: []core.Delivered{{From: "sibling", Text: "reply"}}},
		{Kind: core.EvInput, Origin: core.OriginUser, Steer: true, Text: "one more thing"},
		{Kind: core.EvNotice, Origin: core.OriginUser, Error: "not delivered", Text: "try again"},
		{Kind: core.EvMessage, Text: "assistant"},
	} {
		events = append(events, ledger.Record{Topic: "thread/" + string(id), Data: ledger.JSON(e)})
	}
	must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, events, "", nil))
	c := connect(t, s)
	for _, tc := range []struct {
		mode      string
		seq, want int64
	}{
		{"next", 1, 2}, {"next", 2, 7}, {"next", 7, 8}, {"next", 8, 0},
		{"previous", 9, 8}, {"previous", 8, 7}, {"previous", 7, 2}, {"previous", 2, 0},
	} {
		var got int64
		must(t, c.CallID("jump", "thread.userMessage", CommandArgs{Thread: id, Seq: tc.seq, Mode: tc.mode}, &got))
		if got != tc.want {
			t.Errorf("%s from %d: got %d, want %d", tc.mode, tc.seq, got, tc.want)
		}
	}
	for _, q := range []CommandArgs{{Thread: id, Seq: 4}, {Thread: id, Mode: "next"}, {Thread: "missing", Mode: "previous", Seq: 2}} {
		if err := c.Call("thread.userMessage", q, nil); err == nil {
			t.Fatalf("accepted invalid cursor: %+v", q)
		}
	}
}

func TestSearchAndAroundBySeq(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	var ids []core.ThreadID
	for range 2 {
		id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "not yet delivered"}, "")
		must(t, err)
		ids = append(ids, id)
		topic := "thread/" + string(id)
		events := []ledger.Record{
			{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvTurnStarted})},
			{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvMessage, Text: "Welcome 搜索结果"})},
			{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvTurnCompleted})},
		}
		must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, events, "", nil))
	}
	must(t, s.Bus.Archive(ids[0], bus.Archive{Archived: true}, ""))
	must(t, s.Bus.Stop(bus.User, ids[1], "", ""))
	args := CommandArgs{Query: "wel 搜索"}
	var found ledger.Conversations
	must(t, c.CallID("find", "search", args, &found))
	if got := found.Conversations; len(got) != 2 || got[0].Hit.Thread != ids[1] || got[1].Hit.Thread != ids[0] || found.More {
		t.Fatal(found)
	}
	hit := found.Conversations[0].Hit
	args.Thread = hit.Thread
	var page ledger.SearchPage
	must(t, c.CallID("find", "thread.search", args, &page))
	if len(page.Hits) != 1 || page.Hits[0] != hit || page.Count != 1 || page.Cursor != 0 {
		t.Fatal(page)
	}
	if err := c.Call("thread.search", CommandArgs{Query: "wel"}, nil); err == nil {
		t.Fatal("searched an unknown thread")
	}
	if cached, err := s.DB.Command("find"); err != nil || cached != nil {
		t.Fatal("cached search", err)
	}
	if hit.Seq != 2 || hit.Role != "assistant" || hit.Message != "" || hit.Snippet != "Welcome 搜索结果" {
		t.Fatal(hit)
	}
	var h History
	must(t, c.Call("thread.around", CommandArgs{Thread: hit.Thread, Seq: hit.Seq, Limit: 3}, &h))
	if h.Anchor != 2 || h.First != 1 || h.Seq != 3 || len(h.Events) != 3 || !bytes.Contains(h.Events[1], []byte(hit.Snippet)) {
		t.Fatal(h)
	}
	for _, a := range []CommandArgs{
		{Thread: hit.Thread, Seq: 50, Limit: 1},
		{Thread: hit.Thread, Seq: -1, Limit: 1},
		{Thread: hit.Thread, Seq: 2, Message: "ambiguous", Limit: 1},
		{Thread: hit.Thread, Limit: 1},
	} {
		if err := c.Call("thread.around", a, nil); err == nil {
			t.Fatalf("accepted invalid anchor %+v", a)
		}
	}
}

func TestUnsubscribe(t *testing.T) {
	s := setup(t)
	a, err := s.Bus.Create(bus.User, bus.Spawn{Task: "a"}, "")
	must(t, err)
	b, err := s.Bus.Create(bus.User, bus.Spawn{Task: "b"}, "")
	must(t, err)
	c := connect(t, s)
	for i, id := range []core.ThreadID{a, b} {
		must(t, c.send(control(Packet{T: "sub", Topic: "thread/" + string(id), Tail: 10, Gen: new(int64(i))})))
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
				event := core.Event{Kind: core.EvMessage, Text: strings.Repeat("x", 3800)}
				records := make([]ledger.Record, 256)
				for i := range records {
					event.Offset = i + 1
					records[i] = ledger.Record{Topic: topic, Data: ledger.JSON(event)}
				}
				must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, records, "", nil))
				c := connect(t, s)
				old, current := int64(1), int64(2)
				must(t, c.send(control(Packet{T: "sub", Topic: topic, Gen: &old})))
				if mode == "unsub" {
					must(t, c.send(control(Packet{T: "unsub", Topic: topic})))
				} else {
					// Force the old snapshot into the pipe before replacing it.
					synctest.Wait()
				}
				must(t, c.send(control(Packet{T: "sub", Topic: topic, Gen: &current, Tail: 1})))
				synctest.Wait()
				var got []core.Event
				for len(c.frames) > 0 {
					p := next(t, c)
					if p.T != "snapshot" || p.Topic != topic || p.Gen == nil {
						t.Fatal("expected tagged snapshot", p.T, p.Topic, p.Gen)
					}
					if *p.Gen == old {
						continue
					}
					if *p.Gen != current || p.First != 256 || p.Seq != 256 || p.More {
						t.Fatal("unexpected snapshot", *p.Gen, p.First, p.Seq)
					}
					var page []core.Event
					must(t, json.Unmarshal(p.Data, &page))
					got = append(got, page...)
				}
				if len(got) != 1 || got[0].Offset != event.Offset || got[0].Text != event.Text {
					t.Fatal("expected only the last event", len(got))
				}
			})
		})
	}
}

func TestSubscriptionErrorGeneration(t *testing.T) {
	c := connect(t, setup(t))
	must(t, c.send(control(Packet{T: "sub", Topic: "index"})))
	if p := next(t, c); p.T != "error" || p.Topic != "index" || p.Error == nil || !strings.Contains(p.Error.Message, "gen") {
		t.Fatal("accepted subscription without gen", p)
	}
	gen := int64(0)
	for _, sub := range []Packet{{T: "sub", Topic: "index", Tail: 1, Gen: &gen}, {T: "sub", Topic: "missing", Gen: &gen}} {
		must(t, c.send(control(sub)))
		if p := next(t, c); p.T != "error" || p.Topic != sub.Topic || p.Gen == nil || *p.Gen != gen {
			t.Fatal(p)
		}
	}
}

func TestAroundQuestionAndFork(t *testing.T) {
	s, start := sessions(t)
	sess := start()
	id := sess.Spec.Thread
	c := connect(t, s)
	var fork core.ThreadID
	if err := c.Call("thread.fork", CommandArgs{Thread: id}, &fork); err == nil {
		t.Fatal("forked running turn")
	}
	q := &core.Request{ID: "test/1", Kind: core.RequestQuestion, Questions: []core.Question{{ID: "1", Text: "Which box?"}}}
	sess.Emit(core.Event{Kind: core.EvRequest, Request: q})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	args := CommandArgs{Thread: id, Request: string(id) + "/test/1", Limit: 1}
	var page History
	must(t, c.Call("thread.around", args, &page))
	if len(page.Events) != 1 || !bytes.Contains(page.Events[0], []byte(`"kind":"request"`)) {
		t.Fatal(page)
	}
	first := page.Anchor
	args.Request = "other/test/1"
	if err := c.Call("thread.around", args, nil); err == nil {
		t.Fatal("looked up another thread's question")
	}
	args.Request = string(id) + "/test/1"
	sess.Emit(core.Event{Kind: core.EvRequestResolved, Request: q, Resolution: &core.Resolution{Answers: map[string]string{"1": "blue"}}})
	sess.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].CanFork })
	must(t, c.Call("thread.around", args, &page))
	if page.Anchor <= first || len(page.Events) != 1 || !bytes.Contains(page.Events[0], []byte("blue")) {
		t.Fatal(page)
	}
	_, end, err := s.DB.Bounds("thread/" + string(id))
	must(t, err)
	must(t, c.CallID("fork", "thread.fork", CommandArgs{Thread: id, Seq: end}, &fork))
	var again core.ThreadID
	must(t, c.CallID("fork", "thread.fork", CommandArgs{Thread: id, Seq: end}, &again))
	th, live, err := s.Bus.Lookup(fork)
	must(t, err)
	if again != fork || live != nil || th.Fork == nil || th.Fork.Through != end || th.Fork.Source != id || len(s.Bus.Index().Threads) != 2 {
		t.Fatal(th)
	}
}

func TestLiveApprovalPages(t *testing.T) {
	s, start := sessions(t)
	sess := start()
	detail := strings.Repeat("<", pageLimit/6+3) + strings.Repeat("<界>", 230000) + "完整命令"
	q := core.Request{ID: "very/long", Kind: core.RequestPermission, Title: strings.Repeat("<", 240), Detail: detail}
	sess.Emit(core.Event{Kind: core.EvRequest, Request: &q})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	preview := s.Bus.Index().Inbox[0]
	if !preview.Truncated || preview.Request.Detail == detail {
		t.Fatal("unmarked preview")
	}
	c := connect(t, s)
	key := string(sess.Spec.Thread) + "/" + q.ID
	var got strings.Builder
	for offset := 0; ; {
		var page RequestPage
		must(t, c.CallID("same-id", "request.read", CommandArgs{Request: key, Offset: offset}, &page))
		if page.Request.ID != q.ID || page.Request.Title != q.Title || page.Request.Kind != q.Kind {
			t.Fatal("mismatched request")
		}
		got.WriteString(page.Request.Detail)
		if page.Next == 0 {
			break
		}
		if page.Next != got.Len() || page.Next <= offset {
			t.Fatal("non-contiguous page", offset, page.Next)
		}
		offset = page.Next
	}
	if got.String() != detail {
		t.Fatal("approval lost text")
	}
	full, err := c.Request(key)
	must(t, err)
	if full.ID != key || full.Title != q.Title || full.Detail != detail {
		t.Fatal("CLI did not receive the full request")
	}
	for _, offset := range []int{-1, strings.Index(detail, "界") + 1, len(detail) + 1} {
		if c.Call("request.read", CommandArgs{Request: key, Offset: offset}, nil) == nil {
			t.Fatal("invalid offset", offset)
		}
	}
	sess.Emit(core.Event{Kind: core.EvRequestResolved, Request: &q})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 0 })
	if c.Call("request.read", CommandArgs{Request: key}, nil) == nil {
		t.Fatal("stale request")
	}
}

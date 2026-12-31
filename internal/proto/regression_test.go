package proto

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type controlledSession struct {
	*fake.Session
	resolving chan context.Context
	release   chan struct{}
}

func (s *controlledSession) Resolve(ctx context.Context, id string, r core.Resolution) error {
	if s.resolving != nil {
		s.resolving <- ctx
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.release:
		}
	}
	return s.Session.Resolve(ctx, id, r)
}
func sessions(t *testing.T) (*Server, func() *controlledSession) {
	return sessionsWithList(t, nil)
}
func sessionsWithList(t *testing.T, list core.ListFunc) (*Server, func() *controlledSession) {
	opened := make(chan *controlledSession, 1)
	s := setupServer(t, func(session *fake.Session) core.Session {
		v := &controlledSession{Session: session}
		opened <- v
		return v
	}, list)
	return s, func() *controlledSession {
		_, err := s.Bus.Create(bus.User, bus.Spawn{Task: "test"}, "")
		must(t, err)
		v := <-opened
		v.Emit(core.Event{Kind: core.EvReady})
		select {
		case in := <-v.Inputs:
			v.Emit(core.Event{Kind: core.EvTurnStarted, Origin: in.Origin})
			v.Emit(core.Event{Kind: core.EvInput, Origin: in.Origin, Markers: in.Markers})
		case <-time.After(3 * time.Second):
			t.Fatal("missing input")
		}
		return v
	}
}
func waitFor(t *testing.T, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSlowResolveDoesNotBlockConnection(t *testing.T) {
	s, start := sessions(t)
	session := start()
	session.resolving = make(chan context.Context, 1)
	session.release = make(chan struct{})
	defer close(session.release)
	session.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "pending"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 1 })
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() { defer close(done); s.Handle(t.Context(), server) }()
	defer client.Close()
	must(t, client.SetDeadline(time.Now().Add(time.Second)))
	hello(t, client)
	args := CommandArgs{Request: s.Bus.Index().Inbox[0].Request.ID}
	must(t, WriteFrame(client, control(Packet{T: "cmd", ID: "slow", Op: "request.resolve", Args: ledger.JSON(args)})))
	ctx := <-session.resolving
	must(t, WriteFrame(client, control(Packet{T: "cmd", ID: "fast", Op: "status"})))
	f, err := ReadFrame(client)
	must(t, err)
	if !bytes.Contains(f.Data, []byte(`"id":"fast"`)) {
		t.Fatal(string(f.Data))
	}
	client.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Handle still running")
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("adapter context still live")
	}
}
func TestInterruptTargetsObservedTurn(t *testing.T) {
	s, start := sessions(t)
	session := start()
	session.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
	session.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
	session.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "barrier"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 1 })
	c := connect(t, s)
	args := map[string]any{"thread": session.Spec.Thread, "turn": 1}
	if err := c.Call("thread.interrupt", args, nil); err == nil || !strings.Contains(err.Error(), "turn already ended") {
		t.Fatal("stale interrupt", err)
	}
	delete(args, "turn")
	if err := c.Call("thread.interrupt", args, nil); err == nil {
		t.Fatal("missing turn accepted")
	}
	subscribe(t, c, "index", nil)
	if p := next(t, c); !bytes.Contains(p.Data, []byte(`"turn":2`)) {
		t.Fatal(string(p.Data))
	}
	subscribe(t, c, "thread/"+string(session.Spec.Thread), nil)
	f, err := c.Next()
	must(t, err)
	if !bytes.Contains(f.Data, []byte(`"turn":2`)) {
		t.Fatal(string(f.Data))
	}
	args["turn"] = 2
	must(t, c.Call("thread.interrupt", args, nil))
	waitFor(t, func() bool { return s.Bus.Index().Threads[0].State == ledger.Idle })
}
func TestResolvedRequestCannotReplay(t *testing.T) {
	s, start := sessions(t)
	session := start()
	session.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "one"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 1 })
	args := CommandArgs{Request: s.Bus.Index().Inbox[0].Request.ID}
	c := connect(t, s)
	must(t, c.CallID("resolve", "request.resolve", args, nil))
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) == 0 })
	_, err := s.DB.Exec("DELETE FROM commands WHERE id='resolve'")
	must(t, err)
	if err := c.CallID("resolve", "request.resolve", args, nil); err == nil || !strings.Contains(err.Error(), "not pending") {
		t.Fatal(err)
	}
	if len(session.Resolved) != 1 {
		t.Fatal("duplicate resolution")
	}
}

func TestIndexSnapshotPages(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	for range 3 {
		must(t, c.Call("thread.create", bus.Spawn{Task: "test", Model: strings.Repeat("m", 360<<10)}, nil))
	}
	subscribe(t, c, "index", nil)
	var count, pages int
	for {
		p := next(t, c)
		if p.T != "snapshot" {
			t.Fatal(p.T, p.Error)
		}
		var x bus.Index
		must(t, json.Unmarshal(p.Data, &x))
		count += len(x.Threads)
		pages++
		if !p.More {
			break
		}
	}
	if count != 3 || pages < 2 {
		t.Fatal(count, pages)
	}
	x, err := c.Index()
	must(t, err)
	if len(x.Threads) != 3 {
		t.Fatal("incomplete client index")
	}
}
func TestIndexHasShortRequestPreview(t *testing.T) {
	s, start := sessions(t)
	v := start()
	long := strings.Repeat("界", 10000)
	v.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "ask", Title: long, Detail: long}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	q := s.Bus.Index().Inbox[0].Request
	if q.Title == long || q.Detail == long {
		t.Error("unbounded request in index")
	}
	c := connect(t, s)
	subscribe(t, c, "thread/"+string(v.Spec.Thread), nil)
	if !bytes.Contains(next(t, c).Data, []byte(long)) {
		t.Fatal("lost full request")
	}
}
func TestOversizeEventOnWire(t *testing.T) {
	s, start := sessions(t)
	v := start()
	topic := "thread/" + string(v.Spec.Thread)
	v.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "barrier"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	c := connect(t, s)
	subscribe(t, c, topic, nil)
	since := next(t, c).Seq
	large := strings.Repeat("<界>", 150000)
	v.Emit(core.Event{Kind: core.EvMessage, ItemID: "big", Text: large})
	check := func(p Packet) {
		t.Helper()
		if p.Seq != since+1 || !bytes.Contains(append(p.Ev, p.Data...), []byte(`"truncated":true`)) {
			t.Fatal(p.T, p.Seq, p.Error)
		}
	}
	check(next(t, c))
	subscribe(t, c, topic, &since)
	check(next(t, c))
	subscribe(t, c, topic, nil)
	for {
		p := next(t, c)
		if !p.More {
			check(p)
			break
		}
	}
	full, err := s.Bus.Read(bus.Read{Thread: v.Spec.Thread})
	must(t, err)
	if !strings.Contains(full, large) {
		t.Fatal("ledger was truncated")
	}
}
func TestStopClearsStreamingText(t *testing.T) {
	s, start := sessions(t)
	v := start()
	topic := "thread/" + string(v.Spec.Thread)
	v.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "cut", Text: "unfinished"})
	waitFor(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.partial) > 0 })
	must(t, s.Bus.Stop(bus.User, v.Spec.Thread, "", ""))
	c := connect(t, s)
	subscribe(t, c, topic, nil)
	if next(t, c).T != "snapshot" {
		t.Fatal("missing snapshot")
	}
	s.Publish(ledger.Record{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvNotice, Text: "barrier"})})
	if p := next(t, c); p.T != "ev" {
		t.Fatal("stale partial", p)
	}
}

func TestLargeDeltaOffsets(t *testing.T) {
	s, start := sessions(t)
	v := start()
	topic := "thread/" + string(v.Spec.Thread)
	text := strings.Repeat("界<&", 100000)
	v.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "large", Text: text})
	waitFor(t, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.partial[deltaKey{topic, "large", false}]) == len(text)
	})
	c := connect(t, s)
	subscribe(t, c, topic, nil)
	if next(t, c).T != "snapshot" {
		t.Fatal("missing snapshot")
	}
	var got strings.Builder
	for got.Len() < len(text) {
		p := next(t, c)
		if p.T != "delta" || p.Off != got.Len() {
			t.Fatal(p.T, p.Off)
		}
		got.WriteString(p.Text)
	}
	if got.String() != text {
		t.Fatal("corrupt delta")
	}
}

func TestCommandCacheFailureStopsBus(t *testing.T) {
	s := setup(t)
	s.ConfigGet = func() any { return nil }
	s.ConfigSet = func(json.RawMessage) (any, error) { return true, nil }
	_, err := s.DB.Exec("CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
	must(t, err)
	c := connect(t, s)
	must(t, c.Call("status", nil, nil))
	if err := c.Call("config.set", struct{}{}, nil); err == nil || !strings.Contains(err.Error(), "disk failure") {
		t.Fatal("expected command cache write failure", err)
	}
	if err := s.Bus.Err(); err == nil {
		t.Fatal("bus still accepting commands")
	}
}

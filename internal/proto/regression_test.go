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
	term      core.Terminal
	resolving chan context.Context
	release   chan struct{}
}

func (s *controlledSession) Terminal() core.Terminal { return s.term }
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
func sessions(t *testing.T) (*Server, func(core.Terminal) *controlledSession) {
	opened := make(chan *controlledSession, 1)
	s := setupWithSession(t, func(session *fake.Session) core.Session {
		v := &controlledSession{Session: session}
		opened <- v
		return v
	})
	return s, func(term core.Terminal) *controlledSession {
		_, err := s.Bus.Create(bus.User, bus.Spawn{Task: "test"}, "")
		must(t, err)
		v := <-opened
		v.term = term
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

type keyScreen struct {
	screen
	keys    chan string
	release chan struct{}
}

func newScreen() *keyScreen {
	return &keyScreen{screen: screen{make(chan []byte), make(chan struct{}, 4)}, keys: make(chan string, 4)}
}
func (s *keyScreen) Write(p []byte) (int, error) {
	s.keys <- string(p)
	if s.release != nil {
		<-s.release
	}
	return len(p), nil
}

type slowResize struct {
	*keyScreen
	started chan struct{}
}

func (s *slowResize) Resize(int, int) error {
	close(s.started)
	<-s.release
	return nil
}

func TestServeStopsWithBlockedTerminal(t *testing.T) {
	s, start := sessions(t)
	scr := &slowResize{newScreen(), make(chan struct{})}
	scr.release = make(chan struct{})
	defer close(scr.release)
	v := start(scr)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer ln.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, ln) }()
	conn, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second)
	must(t, err)
	defer conn.Close()
	must(t, conn.SetDeadline(time.Now().Add(4*time.Second)))
	c, err := Connect(conn)
	must(t, err)
	defer c.Close()
	var ch uint32
	must(t, c.Call("term.open", CommandArgs{Thread: v.Spec.Thread}, &ch))
	must(t, c.Keys(ch, []byte("blocked")))
	select {
	case <-scr.keys:
	case <-time.After(time.Second):
		t.Fatal("write did not start")
	}
	args := CommandArgs{Channel: ch, Cols: 70, Rows: 24}
	must(t, c.send(control(Packet{T: "cmd", Op: "term.resize", ID: "resize", Args: ledger.JSON(args)})))
	select {
	case <-scr.started:
	case <-time.After(time.Second):
		t.Fatal("resize blocked behind input")
	}
	must(t, c.Call("status", nil, nil))
	cancel()
	select {
	case err := <-done:
		must(t, err)
	case <-time.After(time.Second):
		t.Fatal("shutdown waiting on terminal")
	}
}

func TestTerminalCommandsAreConnectionLocal(t *testing.T) {
	s, start := sessions(t)
	one, two := newScreen(), newScreen()
	a, b := start(one), start(two)
	c := connect(t, s)
	var ch, other uint32
	args := CommandArgs{Thread: a.Spec.Thread}
	must(t, c.CallID("old", "term.open", args, &ch))
	c.Close()
	restart := NewServer(s.DB)
	restart.Bus = s.Bus
	c = connect(t, restart)
	must(t, c.Call("term.open", CommandArgs{Thread: b.Spec.Thread}, &other))
	must(t, c.CallID("old", "term.open", args, &ch))
	if ch == other {
		t.Fatal("old channel now belongs to a different thread")
	}
	must(t, c.Keys(ch, []byte("key")))
	select {
	case <-one.keys:
	case <-two.keys:
		t.Fatal("key sent to the wrong thread")
	case <-time.After(time.Second):
		t.Fatal("lost key")
	}
	must(t, c.CallID("resize", "term.resize", CommandArgs{Channel: ch, Cols: 40, Rows: 25}, nil))
	must(t, c.CallID("close", "term.close", CommandArgs{Channel: ch}, nil))
	for _, id := range []string{"old", "resize", "close"} {
		cached, err := s.DB.Command(id)
		must(t, err)
		if cached != nil {
			t.Fatal("cached", id)
		}
	}
}
func TestTerminalInputOverflowIsLocal(t *testing.T) {
	s, start := sessions(t)
	scr := newScreen()
	scr.release = make(chan struct{})
	session := start(scr)
	c := connect(t, s)
	defer close(scr.release)
	var ch uint32
	must(t, c.Call("term.open", CommandArgs{Thread: session.Spec.Thread}, &ch))
	must(t, c.Keys(ch, []byte("first")))
	<-scr.keys
	for range 80 {
		must(t, c.Keys(ch, make([]byte, 8192)))
	}
	must(t, c.Call("status", nil, nil))
	for {
		frame, err := c.Next()
		must(t, err)
		if frame.Channel != 0 {
			continue
		}
		var packet struct {
			T       string `json:"t"`
			Channel uint32 `json:"channel"`
			Error   *Error `json:"error"`
		}
		must(t, json.Unmarshal(frame.Data, &packet))
		if packet.T != "error" || packet.Channel != ch || packet.Error == nil {
			t.Fatal(packet)
		}
		break
	}
	if err := c.Call("term.close", CommandArgs{Channel: ch}, nil); err == nil {
		t.Fatal("channel still open")
	}
}
func TestSlowResolveDoesNotBlockConnection(t *testing.T) {
	s, start := sessions(t)
	session := start(nil)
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
	session := start(nil)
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
	must(t, c.Subscribe("index", nil))
	if p := next(t, c); !bytes.Contains(p.Data, []byte(`"turn":2`)) {
		t.Fatal(string(p.Data))
	}
	must(t, c.Subscribe("thread/"+string(session.Spec.Thread), nil))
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
	session := start(nil)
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
	must(t, c.Subscribe("index", nil))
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
	v := start(nil)
	long := strings.Repeat("界", 10000)
	v.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "ask", Title: long, Detail: long}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	q := s.Bus.Index().Inbox[0].Request
	if q.Title == long || q.Detail == long {
		t.Error("unbounded request in index")
	}
	c := connect(t, s)
	must(t, c.Subscribe("thread/"+string(v.Spec.Thread), nil))
	if !bytes.Contains(next(t, c).Data, []byte(long)) {
		t.Fatal("lost full request")
	}
}
func TestOversizeEventOnWire(t *testing.T) {
	s, start := sessions(t)
	v := start(nil)
	topic := "thread/" + string(v.Spec.Thread)
	v.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "barrier"}})
	waitFor(t, func() bool { return len(s.Bus.Index().Inbox) > 0 })
	c := connect(t, s)
	must(t, c.Subscribe(topic, nil))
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
	must(t, c.Subscribe(topic, &since))
	check(next(t, c))
	must(t, c.Subscribe(topic, nil))
	for {
		p := next(t, c)
		if !p.More {
			check(p)
			break
		}
	}
	full, err := s.Bus.Read(bus.User, v.Spec.Thread, "last", "")
	must(t, err)
	if !strings.Contains(full, large) {
		t.Fatal("ledger was truncated")
	}
}
func TestStopClearsStreamingText(t *testing.T) {
	s, start := sessions(t)
	v := start(nil)
	topic := "thread/" + string(v.Spec.Thread)
	v.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "cut", Text: "unfinished"})
	waitFor(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.partial) > 0 })
	must(t, s.Bus.Stop(bus.User, v.Spec.Thread, "", ""))
	c := connect(t, s)
	must(t, c.Subscribe(topic, nil))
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
	v := start(nil)
	topic := "thread/" + string(v.Spec.Thread)
	text := strings.Repeat("界<&", 100000)
	v.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "large", Text: text})
	waitFor(t, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.partial[deltaKey{topic, "large"}]) == len(text)
	})
	c := connect(t, s)
	must(t, c.Subscribe(topic, nil))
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
	s, start := sessions(t)
	start(nil)
	_, err := s.DB.Exec("CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
	must(t, err)
	c := connect(t, s)
	if err := c.Call("status", nil, nil); err == nil {
		t.Fatal("command cache succeeded")
	}
	if err := s.Bus.Err(); err == nil {
		t.Fatal("bus still accepting commands")
	}
}

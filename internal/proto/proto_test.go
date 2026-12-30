package proto

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func TestFraming(t *testing.T) {
	var b bytes.Buffer
	f := Frame{42, []byte("λ")}
	must(t, WriteFrame(&b, f))
	if !bytes.Equal(b.Bytes()[:8], []byte{0, 0, 0, 6, 0, 0, 0, 42}) {
		t.Fatal(b.Bytes())
	}
	got, err := ReadFrame(&b)
	must(t, err)
	if got.Channel != 42 || string(got.Data) != "λ" {
		t.Fatal(got)
	}
	for _, bad := range [][]byte{{0, 0, 0, 3}, {0, 16, 0, 1}, {0, 0, 0, 5, 0, 0, 0, 0}} {
		if _, err = ReadFrame(bytes.NewReader(bad)); err == nil {
			t.Fatal("malformed frame accepted")
		}
	}
	if WriteFrame(io.Discard, Frame{Data: make([]byte, MaxFrame)}) == nil {
		t.Fatal("oversize")
	}
}

func setup(t *testing.T) *Server {
	return setupWithSession(t, func(s *fake.Session) core.Session { return s })
}

func setupWithSession(t *testing.T, wrap func(*fake.Session) core.Session) *Server {
	home := t.TempDir()
	t.Setenv("LUMI_HOME", home)
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	must(t, err)
	s := NewServer(db)
	a := &fake.Adapter{}
	s.Bus, err = bus.Open(db, bus.Config{Instances: map[string]core.Instance{"fake": {Harness: fake.Harness}}, Default: "fake", Publish: s.Publish, Delta: s.Delta, Clear: s.Clear, Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
		session, err := a.Open(ctx, core.SessionSpec{Thread: th.ID})
		if err != nil {
			return nil, nil, err
		}
		return wrap(session.(*fake.Session)), nil, nil
	}})
	must(t, err)
	t.Cleanup(func() { s.Bus.Close(); db.Close() })
	return s
}
func pipe(t *testing.T, s *Server) net.Conn {
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() { defer close(done); s.Handle(t.Context(), server) }()
	must(t, client.SetDeadline(time.Now().Add(4*time.Second)))
	t.Cleanup(func() { client.Close(); <-done })
	return client
}
func connect(t *testing.T, s *Server) *Client {
	c, err := Connect(pipe(t, s))
	must(t, err)
	t.Cleanup(func() { c.Close() })
	return c
}
func subscribe(t *testing.T, c *Client, topic string, since *int64) int64 {
	t.Helper()
	gen, err := c.Subscribe(topic, since)
	must(t, err)
	return gen
}
func next(t *testing.T, c *Client) Packet {
	t.Helper()
	f, err := c.Next()
	must(t, err)
	var m Packet
	must(t, json.Unmarshal(f.Data, &m))
	return m
}
func hello(t *testing.T, c net.Conn) {
	must(t, WriteFrame(c, control(map[string]any{"t": "hello", "protocol": [2]int{1, 1}})))
	_, err := ReadFrame(c)
	must(t, err)
}
func TestHandshakeAndHeartbeat(t *testing.T) {
	s := setup(t)
	conn := pipe(t, s)
	must(t, WriteFrame(conn, control(map[string]any{"t": "hello", "protocol": [2]int{2, 3}})))
	f, err := ReadFrame(conn)
	must(t, err)
	if !bytes.Contains(f.Data, []byte("no common protocol")) {
		t.Fatal(string(f.Data))
	}
	if _, err = ReadFrame(conn); !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	s.ping = 10 * time.Millisecond
	s.timeout = 150 * time.Millisecond
	conn = pipe(t, s)
	hello(t, conn)
	n := 0
	for {
		f, err = ReadFrame(conn)
		if err != nil {
			break
		}
		n++
	}
	if !errors.Is(err, io.EOF) || n < 1 {
		t.Fatal(err, n)
	}
	client := connect(t, s)
	time.Sleep(2 * s.timeout)
	must(t, client.Call("status", nil, nil))
}
func TestDedupeAndReplay(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	if c.Welcome.Machine.ID != s.DB.Machine {
		t.Fatal(c.Welcome)
	}
	subscribe(t, c, "index", nil)
	first := next(t, c)
	if first.T != "snapshot" || first.Seq != 0 {
		t.Fatal(first)
	}
	a := bus.Spawn{Task: "one"}
	var id, id2 core.ThreadID
	must(t, c.CallID("create", "thread.create", a, &id))
	if ev := next(t, c); ev.T != "ev" || ev.Seq != 1 {
		t.Fatal(ev)
	}
	c.Close()
	c = connect(t, s)
	must(t, c.CallID("create", "thread.create", a, &id2))
	if id == "" || id != id2 || len(s.Bus.Index().Threads) != 1 {
		t.Fatal(id, id2)
	}
	subscribe(t, c, "index", &first.Seq)
	if ev := next(t, c); ev.T != "ev" || ev.Seq != 1 {
		t.Fatal(ev)
	}
	old := int64(-1)
	subscribe(t, c, "index", &old)
	for ev := next(t, c); ; ev = next(t, c) {
		if ev.T == "snapshot" {
			if !bytes.Contains(ev.Data, []byte(id)) {
				t.Fatal(ev)
			}
			break
		}
	}
}
func TestSlowSubscriberReset(t *testing.T) {
	s := setup(t)
	conn := pipe(t, s)
	hello(t, conn)
	gen := int64(7)
	must(t, WriteFrame(conn, control(Packet{T: "sub", Topic: "index", Gen: &gen})))
	read := func() Packet {
		f, err := ReadFrame(conn)
		must(t, err)
		var p Packet
		must(t, json.Unmarshal(f.Data, &p))
		if p.Gen == nil || *p.Gen != gen {
			t.Fatal("wrong generation", p.T, p.Gen)
		}
		return p
	}
	if p := read(); p.T != "snapshot" {
		t.Fatal(p.T)
	}
	for i := range 200 {
		s.Publish(ledger.Record{Topic: "index", Seq: int64(i + 1), Data: ledger.JSON(i)})
	}
	for p := read(); p.T != "reset"; p = read() {
		if p.T != "ev" {
			t.Fatal(p.T)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.subscribers) != 0 {
		t.Fatal("still subscribed")
	}
}
func TestDelta(t *testing.T) {
	s := setup(t)
	c := connect(t, s)
	id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "one"}, "")
	must(t, err)
	topic := "thread/" + string(id)
	first := subscribe(t, c, topic, nil)
	if p := next(t, c); p.T != "snapshot" || p.Gen == nil || *p.Gen != first {
		t.Fatal("missing thread snapshot")
	}
	s.Delta(id, core.Event{ItemID: "item", Text: "三"})
	s.Delta(id, core.Event{ItemID: "item", Offset: 3, Text: "!"})
	if p := next(t, c); p.T != "delta" || p.Text != "三!" || p.Off != 0 {
		t.Fatal(p)
	}
	_, n, err := s.DB.Bounds("thread/" + string(id))
	must(t, err)
	if n != 0 {
		t.Fatal("delta persisted")
	}
	gen := subscribe(t, c, topic, nil)
	if gen == first {
		t.Fatal("reused subscription generation")
	}
	if p := next(t, c); p.T != "snapshot" || p.Gen == nil || *p.Gen != gen {
		t.Fatal("missing snapshot on resubscribe")
	}
	if p := next(t, c); p.T != "delta" || p.Off != 0 || p.Text != "三!" || p.Gen == nil || *p.Gen != gen {
		t.Fatal(p)
	}
	s.Delta(id, core.Event{ItemID: "item", Offset: 4, Text: "more"})
	s.Publish(ledger.Record{Topic: "thread/" + string(id), Seq: 1, Data: ledger.JSON(core.Event{Kind: core.EvMessage, ItemID: "item", Text: "三!more"})})
	if p := next(t, c); p.Off != 4 || p.Text != "more" || p.Gen == nil || *p.Gen != gen {
		t.Fatal(p)
	}
	if p := next(t, c); p.T != "ev" || p.Gen == nil || *p.Gen != gen {
		t.Fatal(p)
	}
}

type screen struct {
	out      chan []byte
	attached chan struct{}
}

func (s screen) Attach() ([]byte, <-chan []byte, func(), error) {
	s.attached <- struct{}{}
	return []byte("screen"), s.out, func() {}, nil
}
func (screen) Write(p []byte) (int, error) { return len(p), nil }
func (screen) Resize(int, int) error       { return nil }
func (screen) Text() string                { return "screen" }
func TestTerminalOverflow(t *testing.T) {
	scr := screen{make(chan []byte), make(chan struct{}, 2)}
	term := &terminal{term: scr, done: make(chan struct{}), ready: make(chan struct{}, 1)}
	p := &peer{stream: &stream{done: make(chan struct{})}, low: make(chan *terminal, 1)}
	must(t, term.subscribe())
	go term.pump(p)
	defer term.close()
	<-scr.attached
	scr.out <- make([]byte, terminalLimit+1)
	select {
	case <-scr.attached:
	case <-time.After(time.Second):
		t.Fatal("no repaint")
	}
	// The pump has replaced the pending output before accepting the next bytes.
	scr.out <- []byte{}
	if got := string((<-p.low).pop().Data); got != "screen" {
		t.Fatal(len(got))
	}
}

func TestClientHeartbeatTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, server := net.Pipe()
		defer server.Close()
		go func() {
			ReadFrame(server)
			WriteFrame(server, control(Welcome{T: "welcome", Protocol: 1}))
		}()
		c, err := Connect(client)
		must(t, err)
		defer c.Close()
		time.Sleep(timeout + time.Second)
		if _, err = c.Next(); err == nil || !strings.Contains(err.Error(), "unknown") {
			t.Fatal("no disconnect", err)
		}
	})
}

func TestTerminalPreventsIdleUnload(t *testing.T) {
	for _, last := range []string{"close", "disconnect"} {
		t.Run(last, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				db, err := ledger.Open(":memory:")
				must(t, err)
				t.Cleanup(func() { db.Close() })
				s := NewServer(db)
				const delay = 500 * time.Millisecond
				a := &fake.Adapter{Echo: true}
				inst := core.Instance{Harness: fake.Harness, FakeTerminal: true}
				s.Bus, err = bus.Open(db, bus.Config{
					Default: "fake", Instances: map[string]core.Instance{"fake": inst},
					IdleUnload: delay, Publish: s.Publish, Clear: s.Clear,
					Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
						session, err := a.Open(ctx, core.SessionSpec{Thread: th.ID, Instance: inst, NativeID: th.NativeID})
						return session, nil, err
					},
				})
				must(t, err)
				t.Cleanup(s.Bus.Close)
				c1, c2 := connect(t, s), connect(t, s)
				var id core.ThreadID
				must(t, c1.Call("thread.create", bus.Spawn{Task: "terminal"}, &id))
				synctest.Wait()
				checkLoaded := func(d time.Duration, want bool) {
					t.Helper()
					time.Sleep(d)
					synctest.Wait()
					if th := s.Bus.Index().Threads[0]; th.Loaded != want || th.State != ledger.Idle {
						t.Fatalf("want loaded=%t, got %+v", want, th)
					}
				}
				checkLoaded(delay/2, true)
				var ch1, ch2 uint32
				must(t, c1.Call("term.open", CommandArgs{Thread: id}, &ch1))
				must(t, c2.Call("term.open", CommandArgs{Thread: id}, &ch2))
				subscribe(t, c1, "thread/"+string(id), nil)
				checkLoaded(2*delay, true)
				must(t, c1.Call("term.close", CommandArgs{Channel: ch1}, nil))
				checkLoaded(2*delay, true)
				if last == "close" {
					must(t, c2.Call("term.close", CommandArgs{Channel: ch2}, nil))
				} else {
					c2.Close()
				}
				synctest.Wait()
				checkLoaded(delay-time.Millisecond, true)
				checkLoaded(time.Millisecond, false) // c1 is still subscribed
			})
		})
	}
}

func TestDedupeExpiryAndServerRestart(t *testing.T) {
	first := setup(t)
	c := connect(t, first)
	var id, again core.ThreadID
	args := bus.Spawn{Task: "once"}
	must(t, c.CallID("repeat", "thread.create", args, &id))
	c.Close()
	second := NewServer(first.DB)
	second.Bus = first.Bus
	c = connect(t, second)
	must(t, c.CallID("repeat", "thread.create", args, &again))
	if id != again {
		t.Fatal("lost persisted result")
	}
	var ttl int64
	must(t, first.DB.QueryRow("SELECT expires-unixepoch() FROM commands WHERE id='repeat'").Scan(&ttl))
	if ttl < 86390 || ttl > 86400 {
		t.Fatal(ttl)
	}
	_, err := first.DB.Exec("UPDATE commands SET expires=0 WHERE id='repeat'")
	must(t, err)
	must(t, c.CallID("repeat", "thread.create", args, &again))
	if id == again {
		t.Fatal("expired result reused")
	}
}

func TestThreadPagesAndReplay(t *testing.T) {
	s := setup(t)
	id, err := s.Bus.Create(bus.User, bus.Spawn{Task: "history"}, "")
	must(t, err)
	topic := "thread/" + string(id)
	records := make([]ledger.Record, 260)
	for i := range records {
		records[i] = ledger.Record{Topic: topic, Data: ledger.JSON(core.Event{Kind: core.EvMessage, Offset: i})}
	}
	must(t, s.DB.Commit(ledger.State{}, ledger.State{}, nil, records, "", nil))
	c := connect(t, s)
	subscribe(t, c, topic, nil)
	count := 0
	for {
		p := next(t, c)
		if p.T != "snapshot" {
			t.Fatal(p.T)
		}
		var page []core.Event
		must(t, json.Unmarshal(p.Data, &page))
		for _, e := range page {
			if e.Offset != count {
				t.Fatal("history gap", count)
			}
			count++
		}
		if !p.More {
			break
		}
	}
	if count != len(records) {
		t.Fatal(count)
	}
	since := int64(258)
	subscribe(t, c, topic, &since)
	for i := 259; i <= 260; i++ {
		p := next(t, c)
		if p.T != "ev" || p.Seq != int64(i) {
			t.Fatal(p)
		}
	}
}

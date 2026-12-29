package proto

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type Server struct {
	DB            *ledger.DB
	Bus           *bus.Bus
	Machine       Machine
	ping, timeout time.Duration
	connections   atomic.Int64
	channel       atomic.Uint32
	commands      sync.Map // command id -> completion channel
	mu            sync.Mutex
	subscribers   map[*subscription]bool
	deltas        map[deltaKey]Packet
	partial       map[deltaKey][]byte
	timer         *time.Timer
}

func NewServer(db *ledger.DB) *Server {
	name, _ := os.Hostname()
	return &Server{DB: db, Machine: Machine{db.Machine, name, runtime.GOOS, runtime.GOARCH},
		ping: 10 * time.Second, timeout: timeout, subscribers: make(map[*subscription]bool),
		deltas: make(map[deltaKey]Packet), partial: make(map[deltaKey][]byte)}
}

type peer struct {
	*stream
	server *Server
	high   chan Frame
	low    chan *terminal
	subs   map[string]*subscription
	terms  map[uint32]*terminal
}

func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	var wg sync.WaitGroup
	defer wg.Wait()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { <-ctx.Done(); ln.Close() }()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		wg.Go(func() { s.Handle(ctx, conn) })
	}
}
func (s *Server) Handle(ctx context.Context, rw io.ReadWriteCloser) {
	p := &peer{stream: newStream(rw, s.timeout), server: s, high: make(chan Frame, 16), low: make(chan *terminal, 16), subs: make(map[string]*subscription), terms: make(map[uint32]*terminal)}
	stop := context.AfterFunc(ctx, func() { p.Close() })
	defer stop()
	defer p.Close()
	f, err := p.read()
	if err != nil || f.Channel != 0 {
		return
	}
	var hello struct {
		T        string `json:"t"`
		Protocol [2]int `json:"protocol"`
	}
	if json.Unmarshal(f.Data, &hello) != nil || hello.T != "hello" || hello.Protocol[0] > 1 || hello.Protocol[1] < 1 {
		WriteFrame(p, control(map[string]any{"t": "error", "error": Error{"protocol", "no common protocol", "connection"}}))
		return
	}
	if WriteFrame(p, control(Welcome{T: "welcome", Protocol: 1, Server: Version, Machine: s.Machine})) != nil {
		return
	}
	s.connections.Add(1)
	defer s.connections.Add(-1)
	go p.writer()
	go p.heartbeat()
	defer func() {
		for _, sub := range p.subs {
			s.unsubscribe(sub)
		}
		for _, term := range p.terms {
			term.close()
		}
	}()
	for {
		f, err := p.read()
		if err != nil {
			return
		}
		if f.Channel != 0 {
			if term := p.terms[f.Channel]; term != nil {
				if _, err = term.term.Write(f.Data); err != nil {
					return
				}
			}
			continue
		}
		var m Packet
		if json.Unmarshal(f.Data, &m) != nil {
			return
		}
		switch m.T {
		case "pong":
		case "cmd":
			p.command(ctx, m)
		case "sub":
			p.subscribe(m)
		default:
			return
		}
	}
}

func (p *peer) send(f Frame) bool {
	select {
	case <-p.done:
		return false
	case p.high <- f:
		return true
	}
}
func (p *peer) writer() {
	defer p.Close()
	var pending *terminal
	for {
		select {
		case <-p.done:
			return
		case f := <-p.high:
			if WriteFrame(p, f) != nil {
				return
			}
			continue
		default:
		}
		if pending != nil {
			if f := pending.pop(); len(f.Data) > 0 && WriteFrame(p, f) != nil {
				return
			}
			pending = nil
			continue
		}
		select {
		case <-p.done:
			return
		case f := <-p.high:
			if WriteFrame(p, f) != nil {
				return
			}
		case pending = <-p.low:
		}
	}
}
func (p *peer) heartbeat() {
	tick := time.NewTicker(p.server.ping)
	defer tick.Stop()
	for {
		select {
		case <-p.done:
			return
		case <-tick.C:
			p.send(control(map[string]string{"t": "ping"}))
		}
	}
}

type Status struct {
	Version     string  `json:"version"`
	Machine     Machine `json:"machine"`
	Connections int64   `json:"connections"`
	Threads     int     `json:"threads"`
}
type CommandArgs struct {
	Thread     core.ThreadID   `json:"thread"`
	Request    string          `json:"request"`
	Reason     string          `json:"reason"`
	Resolution core.Resolution `json:"resolution"`
	Answers    []string        `json:"answers,omitempty"`
	Channel    uint32          `json:"channel"`
	Cols       int             `json:"cols"`
	Rows       int             `json:"rows"`
}

type response struct {
	Result json.RawMessage `json:"result,omitempty"`
	Error  *Error          `json:"error,omitempty"`
}

func (p *peer) command(ctx context.Context, m Packet) {
	s := p.server
	var r response
	// Serialize only duplicate ids. An adapter blocked on a native prompt
	// must not delay commands for the other sessions.
	done := make(chan struct{})
	if prior, loaded := s.commands.LoadOrStore(m.ID, done); loaded {
		select {
		case <-prior.(chan struct{}):
		case <-p.done:
			return
		}
	} else {
		defer func() { s.commands.Delete(m.ID); close(done) }()
	}
	cached, err := s.DB.Command(m.ID)
	if err == nil && m.ID == "" {
		err = errors.New("command id required")
	}
	if err == nil {
		if cached != nil {
			err = json.Unmarshal(cached, &r)
			if err == nil && m.Op == "term.open" && r.Error == nil {
				var a CommandArgs
				var id uint32
				json.Unmarshal(m.Args, &a)
				json.Unmarshal(r.Result, &id)
				if p.terms[id] == nil {
					err = p.attach(a.Thread, id)
				}
			}
		} else {
			var result any
			var failure error
			layer := "lumid"
			result, failure = p.execute(ctx, m, &layer)
			if failure != nil {
				r.Error = &Error{"command", failure.Error(), layer}
			} else {
				r.Result = ledger.JSON(result)
			}
			// Bus mutations already cached success in the same SQLite transaction.
			if failure != nil || !(m.Op == "thread.create" || m.Op == "thread.send" || m.Op == "thread.stop" || m.Op == "budget.reset") {
				err = s.DB.SaveCommand(m.ID, ledger.JSON(r))
			}
		}
	}
	if err != nil {
		r = response{Error: &Error{"command", err.Error(), "lumid"}}
	}
	p.send(control(Packet{T: "res", ID: m.ID, OK: r.Error == nil, Result: r.Result, Error: r.Error}))
	if m.Op == "term.open" && r.Error == nil {
		var id uint32
		json.Unmarshal(r.Result, &id)
		t := p.terms[id]
		if t != nil && !t.started {
			t.started = true
			go t.pump(p)
		}
	}
}

func (p *peer) execute(ctx context.Context, m Packet, layer *string) (any, error) {
	s := p.server
	b := s.Bus
	switch m.Op {
	case "status":
		return Status{Version, s.Machine, s.connections.Load(), len(b.Index().Threads)}, nil
	case "thread.create":
		var a bus.Spawn
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return nil, err
		}
		if a.Cwd == "" {
			a.Cwd, _ = os.Getwd()
		}
		return b.Create(bus.User, a, m.ID)
	case "thread.send":
		var a bus.Send
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return nil, err
		}
		return b.Send(bus.User, a, m.ID)
	}
	var a CommandArgs
	if err := json.Unmarshal(m.Args, &a); err != nil {
		return nil, err
	}
	switch m.Op {
	case "thread.stop":
		return true, b.Stop(bus.User, a.Thread, a.Reason, m.ID)
	case "budget.reset":
		return true, b.Reset(a.Thread, m.ID)
	case "thread.interrupt":
		*layer = "adapter"
		return true, b.Interrupt(ctx, a.Thread)
	case "request.resolve":
		*layer = "adapter"
		return true, b.Resolve(ctx, a.Request, a.Resolution, a.Answers)
	case "term.open":
		id := s.channel.Add(1)
		for p.terms[id] != nil {
			id = s.channel.Add(1)
		}
		return id, p.attach(a.Thread, id)
	case "term.close", "term.resize":
		t := p.terms[a.Channel]
		if t == nil {
			return nil, errors.New("unknown terminal channel")
		}
		if m.Op == "term.resize" {
			if a.Cols <= 0 || a.Rows <= 0 {
				return nil, errors.New("invalid terminal size")
			}
			*layer = "adapter"
			return true, t.term.Resize(a.Cols, a.Rows)
		}
		delete(p.terms, a.Channel)
		t.close()
		return true, nil
	default:
		return nil, fmt.Errorf("unknown command %q", m.Op)
	}
}

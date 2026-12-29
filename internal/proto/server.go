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
	"strings"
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
	commands      sync.Map // command id -> *pendingCommand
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
	server  *Server
	high    chan Frame
	low     chan *terminal
	subs    map[string]*subscription
	termsMu sync.Mutex
	channel uint32
	terms   map[uint32]*terminal
}

func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	var wg sync.WaitGroup
	defer wg.Wait()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		select {
		case <-ctx.Done():
		case <-s.Bus.Done():
			cancel()
		}
		ln.Close()
	}()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return s.Bus.Err()
			}
			return err
		}
		wg.Go(func() { s.Handle(ctx, conn) })
	}
}
func (s *Server) Handle(ctx context.Context, rw io.ReadWriteCloser) {
	p := &peer{stream: newStream(rw, s.timeout), server: s, high: make(chan Frame, 16), low: make(chan *terminal, 16), subs: make(map[string]*subscription), terms: make(map[uint32]*terminal)}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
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
		p.termsMu.Lock()
		for id, term := range p.terms {
			delete(p.terms, id)
			term.close()
		}
		p.termsMu.Unlock()
	}()
	for {
		f, err := p.read()
		if err != nil {
			return
		}
		if f.Channel != 0 {
			if term := p.terminal(f.Channel); term != nil {
				select {
				case term.input <- f.Data:
				default:
					p.closeTerminal(f.Channel, errors.New("terminal input queue full"))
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
			switch m.Op {
			case "thread.interrupt", "request.resolve", "term.resize":
				go p.command(ctx, m)
			default:
				p.command(ctx, m)
			}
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
	Turn       int             `json:"turn,omitempty"`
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

type pendingCommand struct {
	done     chan struct{}
	response response
}

func (p *peer) command(ctx context.Context, m Packet) {
	reply := func(r response) {
		p.send(control(Packet{T: "res", ID: m.ID, OK: r.Error == nil, Result: r.Result, Error: r.Error}))
	}
	if m.ID == "" {
		reply(response{Error: &Error{"command", "command id required", "lumid"}})
		return
	}
	if strings.HasPrefix(m.Op, "term.") {
		r, _ := p.execute(ctx, m)
		reply(r)
		if m.Op == "term.open" && r.Error == nil {
			t := p.terminal(p.channel)
			go t.pump(p)
			go t.writeInput(p)
		}
		return
	}
	// A duplicate can wait for the original without blocking this reader.
	s := p.server
	cmd := &pendingCommand{done: make(chan struct{})}
	if prior, loaded := s.commands.LoadOrStore(m.ID, cmd); loaded {
		go func(prev *pendingCommand) {
			select {
			case <-ctx.Done():
			case <-prev.done:
				reply(prev.response)
			}
		}(prior.(*pendingCommand))
		return
	}
	cached, err := s.DB.Command(m.ID)
	if err == nil {
		if cached != nil {
			err = json.Unmarshal(cached, &cmd.response)
		} else {
			var saved bool
			cmd.response, saved = p.execute(ctx, m)
			if !saved && ctx.Err() == nil {
				err = s.Bus.SaveCommand(m.ID, ledger.JSON(cmd.response))
			}
		}
	}
	if err != nil {
		cmd.response = response{Error: &Error{"command", err.Error(), "lumid"}}
	}
	close(cmd.done)
	s.commands.Delete(m.ID)
	reply(cmd.response)
}

// The bool reports whether the bus committed the result with its mutation.
func (p *peer) execute(ctx context.Context, m Packet) (response, bool) {
	s := p.server
	b := s.Bus
	layer := "lumid"
	result := func(v any, err error) (response, bool) {
		if err != nil {
			return response{Error: &Error{"command", err.Error(), layer}}, false
		}
		return response{Result: ledger.JSON(v)}, false
	}
	committed := func(v any, err error) (response, bool) {
		r, _ := result(v, err)
		return r, err == nil
	}
	if err := ctx.Err(); err != nil {
		return result(nil, err)
	}
	switch m.Op {
	case "status":
		return result(Status{Version, s.Machine, s.connections.Load(), len(b.Index().Threads)}, nil)
	case "thread.create":
		var a bus.Spawn
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return result(nil, err)
		}
		if a.Cwd == "" {
			a.Cwd, _ = os.Getwd()
		}
		return committed(b.Create(bus.User, a, m.ID))
	case "thread.send":
		var a bus.Send
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return result(nil, err)
		}
		return committed(b.Send(bus.User, a, m.ID))
	}
	var a CommandArgs
	if err := json.Unmarshal(m.Args, &a); err != nil {
		return result(nil, err)
	}
	switch m.Op {
	case "thread.stop":
		return committed(true, b.Stop(bus.User, a.Thread, a.Reason, m.ID))
	case "budget.reset":
		return committed(true, b.Reset(a.Thread, m.ID))
	case "thread.interrupt":
		if a.Turn <= 0 {
			return result(nil, errors.New("turn required"))
		}
		layer = "adapter"
		return result(true, b.Interrupt(ctx, a.Thread, a.Turn))
	case "request.resolve":
		layer = "adapter"
		return result(true, b.Resolve(ctx, a.Request, a.Resolution, a.Answers))
	case "term.open":
		p.channel++
		return result(p.channel, p.attach(a.Thread, p.channel))
	case "term.close":
		if !p.closeTerminal(a.Channel, nil) {
			return result(nil, errors.New("unknown terminal channel"))
		}
		return result(true, nil)
	case "term.resize":
		t := p.terminal(a.Channel)
		if t == nil {
			return result(nil, errors.New("unknown terminal channel"))
		}
		if a.Cols <= 0 || a.Rows <= 0 {
			return result(nil, errors.New("invalid terminal size"))
		}
		layer = "adapter"
		return result(true, t.term.Resize(a.Cols, a.Rows))
	default:
		return result(nil, fmt.Errorf("unknown command %q", m.Op))
	}
}

package proto

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type Server struct {
	ConfigGet     func() any
	ConfigSet     func(json.RawMessage) (any, error)
	DB            *ledger.DB
	Bus           *bus.Bus
	Machine       Machine
	instances     []InstanceInfo
	defaultID     string
	List          func(context.Context, core.ListQuery) (core.Listing, error)
	files         fileCache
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
	device  string
	upload  *upload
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
		Device   string `json:"device"`
	}
	if json.Unmarshal(f.Data, &hello) != nil || hello.T != "hello" || hello.Protocol[0] > 1 || hello.Protocol[1] < 1 {
		WriteFrame(p, control(map[string]any{"t": "error", "error": Error{"protocol", "no common protocol", "connection"}}))
		return
	}
	if WriteFrame(p, control(Welcome{T: "welcome", Protocol: 1, Server: Version, Machine: s.Machine})) != nil {
		return
	}
	s.connections.Add(1)
	p.device = hello.Device
	var cancelSearch context.CancelFunc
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
		if f.Channel == BlobChannel {
			p.receiveBlob(ctx, f.Data)
			continue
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
			case "blob.put":
				p.beginBlob(m)
			case "fs.search":
				if cancelSearch != nil {
					cancelSearch()
				}
				search, stopSearch := context.WithCancel(ctx)
				cancelSearch = stopSearch
				go func() {
					defer stopSearch()
					p.command(search, m)
				}()
			case "thread.interrupt", "request.resolve", "term.resize", "caps.list", "thread.page", "thread.around", "search":
				go p.command(ctx, m)
			default:
				p.command(ctx, m)
			}
		case "sub":
			p.subscribe(m)
		case "unsub":
			if sub := p.subs[m.Topic]; sub != nil {
				delete(p.subs, m.Topic)
				s.unsubscribe(sub)
			}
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

// InstanceInfo is an allowlist. Never marshal the adapter's launch configuration.
type InstanceInfo struct {
	ID       string       `json:"id"`
	Harness  core.Harness `json:"harness"`
	Name     string       `json:"name,omitempty"`
	Color    string       `json:"color,omitempty"`
	Terminal bool         `json:"terminal"`
}

func (s *Server) SetInstances(instances map[string]core.Instance, defaultID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultID = defaultID
	s.instances = make([]InstanceInfo, 0, len(instances))
	for _, id := range slices.Sorted(maps.Keys(instances)) {
		i := instances[id]
		s.instances = append(s.instances, InstanceInfo{
			ID: id, Harness: i.Harness, Name: i.Name, Color: i.Color,
			Terminal: i.Harness == core.HarnessClaude || i.Harness == core.HarnessCodex || i.Harness == "fake" && i.FakeTerminal,
		})
	}
	s.broadcast(Packet{T: "status", Topic: "index", Data: ledger.JSON(map[string]any{
		"instances": s.instances, "default": defaultID, "version": Version,
	})})
}

type Status struct {
	Version     string         `json:"version"`
	Machine     Machine        `json:"machine"`
	Connections int64          `json:"connections"`
	Threads     int            `json:"threads"`
	Instances   []InstanceInfo `json:"instances"`
	Default     string         `json:"default"`
}
type CommandArgs struct {
	Thread     core.ThreadID         `json:"thread"`
	Before     int64                 `json:"before,omitempty"`
	Seq        int64                 `json:"seq,omitempty"`
	Cursor     int64                 `json:"cursor,omitempty,string"`
	Message    core.MessageID        `json:"message,omitempty"`
	Limit      int                   `json:"limit,omitempty"`
	Settings   *bus.SettingsPatch    `json:"settings,omitempty"`
	Name       string                `json:"name,omitempty"`
	Pinned     bool                  `json:"pinned"`
	Order      int                   `json:"order,omitempty"`
	Archived   bool                  `json:"archived"`
	Instance   string                `json:"instance,omitempty"`
	Cwd        string                `json:"cwd,omitempty"`
	Kinds      []core.CapabilityKind `json:"kinds,omitempty"`
	Server     string                `json:"server,omitempty"`
	Query      string                `json:"query,omitempty"`
	Key        string                `json:"key,omitempty"`
	Value      json.RawMessage       `json:"value,omitempty"`
	Parts      json.RawMessage       `json:"parts,omitempty"`
	Turn       int                   `json:"turn,omitempty"`
	Request    string                `json:"request"`
	Reason     string                `json:"reason"`
	Resolution core.Resolution       `json:"resolution"`
	Answers    []string              `json:"answers,omitempty"`
	Channel    uint32                `json:"channel"`
	Cols       int                   `json:"cols"`
	Rows       int                   `json:"rows"`
}

type response struct {
	Result json.RawMessage `json:"result,omitempty"`
	Error  *Error          `json:"error,omitempty"`
}

type pendingCommand struct {
	done     chan struct{}
	response response
}

func (p *peer) respond(id string, r response) {
	f := control(Packet{T: "res", ID: id, OK: r.Error == nil, Result: r.Result, Error: r.Error})
	if len(f.Data) > MaxFrame-4 {
		f = control(Packet{T: "res", ID: id, Error: &Error{"command", "result exceeds 1 MiB", "lumid"}})
	}
	p.send(f)
}

func (p *peer) command(ctx context.Context, m Packet) {
	id := m.ID
	reply := func(r response) { p.respond(id, r) }
	if m.ID == "" {
		reply(response{Error: &Error{"command", "command id required", "lumid"}})
		return
	}
	switch m.Op {
	case "config.get", "thread.page", "thread.around", "search", "caps.list", "fs.search", "prefs.get", "draft.get", "term.open", "term.close", "term.resize":
		r, _ := p.execute(ctx, m)
		reply(r)
		if m.Op == "term.open" && r.Error == nil {
			t := p.terminal(p.channel)
			go t.pump(p)
			go t.writeInput(p)
		}
		return
	}
	if m.Op == "prefs.put" {
		m.ID = string(ledger.JSON([]string{"prefs.put", p.device, id}))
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
				err = s.Bus.Persist(func(db *ledger.DB) error {
					return db.SaveCommand(m.ID, ledger.JSON(cmd.response))
				})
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
	case "config.get", "config.set":
		if s.ConfigGet == nil || s.ConfigSet == nil {
			return result(nil, errors.New("configuration unavailable"))
		}
		if m.Op == "config.get" {
			return result(s.ConfigGet(), nil)
		}
		return result(s.ConfigSet(m.Args))
	case "status":
		threads := len(b.Index().Threads)
		s.mu.Lock()
		defer s.mu.Unlock()
		return result(Status{
			Version: Version, Machine: s.Machine, Connections: s.connections.Load(),
			Threads: threads, Instances: s.instances, Default: s.defaultID,
		}, nil)
	case "thread.create":
		var a bus.UserSpawn
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return result(nil, err)
		}
		if a.Cwd == "" {
			a.Cwd, _ = os.Getwd()
		}
		return committed(b.CreateUser(a, m.ID))
	case "thread.send":
		var a bus.UserSend
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return result(nil, err)
		}
		return committed(b.SendUser(a, m.ID))
	case "blob.put":
		return committed(p.storeBlob(m))
	}
	var a CommandArgs
	if err := json.Unmarshal(m.Args, &a); err != nil {
		return result(nil, err)
	}
	switch m.Op {
	case "thread.page", "thread.around":
		return result(s.history(m.Op, a))
	case "search":
		return result(s.DB.Search(ctx, a.Query, a.Thread, a.Cursor, a.Limit))
	case "thread.configure":
		if a.Settings == nil {
			return result(nil, errors.New("settings required"))
		}
		return committed(true, b.Configure(a.Thread, *a.Settings, m.ID))
	case "thread.rename":
		return committed(true, b.Rename(a.Thread, a.Name, m.ID))
	case "thread.pin":
		return committed(true, b.Pin(a.Thread, a.Pinned, a.Order, m.ID))
	case "thread.archive":
		return committed(true, b.Archive(a.Thread, a.Archived, m.ID))
	case "caps.list":
		return result(s.capabilities(ctx, a))
	case "fs.search":
		return result(s.files.search(ctx, a.Cwd, a.Query, a.Limit))
	case "draft.get", "draft.put":
		if _, _, err := b.Lookup(a.Thread); err != nil {
			return result(nil, err)
		}
		if m.Op == "draft.get" {
			return result(s.DB.Draft(a.Thread))
		}
		if len(a.Parts) == 0 || a.Parts[0] != '[' || len(a.Parts) > bus.MaxMessage {
			return result(nil, errors.New("draft parts must be an array up to 256 KiB"))
		}
		return committed(true, b.Persist(func(db *ledger.DB) error {
			return db.PutDraft(m.ID, a.Thread, a.Parts)
		}))
	case "prefs.get", "prefs.put":
		if p.device == "" || a.Key == "" {
			return result(nil, errors.New("device and preference key required"))
		}
		if m.Op == "prefs.get" {
			return result(s.DB.Pref(p.device, a.Key))
		}
		if len(a.Value) == 0 || len(a.Value) > bus.MaxMessage {
			return result(nil, errors.New("preference value required, up to 256 KiB"))
		}
		return committed(true, b.Persist(func(db *ledger.DB) error {
			return db.PutPref(m.ID, p.device, a.Key, a.Value)
		}))
	case "thread.load":
		return committed(true, b.Load(a.Thread, m.ID))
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

func (s *Server) capabilities(ctx context.Context, a CommandArgs) (core.Listing, error) {
	q := core.ListQuery{Instance: core.Instance{ID: a.Instance}, Cwd: a.Cwd, Kinds: a.Kinds, Server: a.Server}
	if a.Thread != "" {
		if a.Instance != "" || a.Cwd != "" {
			return core.Listing{}, errors.New("specify thread or instance and cwd")
		}
		t, session, err := s.Bus.Lookup(a.Thread)
		if err != nil {
			return core.Listing{}, err
		}
		q.Instance.ID, q.Cwd, q.Session = t.Instance, t.Cwd, session
	} else if a.Instance == "" || a.Cwd == "" {
		return core.Listing{}, errors.New("thread or instance and cwd required")
	}
	if s.List == nil {
		return core.Listing{Items: []core.Capability{}, Partial: true}, nil
	}
	return s.List(ctx, q)
}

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
	home, _ := os.UserHomeDir()
	return &Server{DB: db, Machine: Machine{ID: db.Machine, Name: name, OS: runtime.GOOS, Arch: runtime.GOARCH, Home: home},
		ping: 10 * time.Second, timeout: timeout, subscribers: make(map[*subscription]bool),
		deltas: make(map[deltaKey]Packet), partial: make(map[deltaKey][]byte)}
}

type peer struct {
	*stream
	server *Server
	device string
	upload *upload
	out    chan Frame
	subs   map[string]*subscription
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
	p := &peer{stream: newStream(rw, s.timeout), server: s, out: make(chan Frame, 16), subs: make(map[string]*subscription)}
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
	if json.Unmarshal(f.Data, &hello) != nil || hello.T != "hello" || hello.Protocol[0] > protocolVersion || hello.Protocol[1] < protocolVersion {
		WriteFrame(p, control(map[string]any{"t": "error", "error": Error{"protocol", "no common protocol", "connection"}}))
		return
	}
	if WriteFrame(p, control(Welcome{T: "welcome", Protocol: protocolVersion, Server: Version, Machine: s.Machine})) != nil {
		return
	}
	s.connections.Add(1)
	p.device = hello.Device
	searches := map[string]context.CancelFunc{}
	var views []core.ThreadID
	defer s.connections.Add(-1)
	go p.writer()
	go p.heartbeat()
	defer func() {
		if len(views) > 0 {
			s.Bus.SetViews(views, nil)
		}
		for _, sub := range p.subs {
			s.unsubscribe(sub)
		}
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
			continue
		}
		var m Packet
		if json.Unmarshal(f.Data, &m) != nil {
			return
		}
		switch m.T {
		case "pong":
		case "views":
			slices.Sort(m.Views)
			next := slices.Compact(m.Views)
			s.Bus.SetViews(views, next)
			views = next
		case "cmd":
			switch m.Op {
			case "blob.put":
				p.beginBlob(m)
			case "fs.search", "search":
				// Only the latest text in a search field matters.
				if stop := searches[m.Op]; stop != nil {
					stop()
				}
				search, stopSearch := context.WithCancel(ctx)
				searches[m.Op] = stopSearch
				go func() {
					defer stopSearch()
					p.command(search, m)
				}()
			case "thread.interrupt", "request.resolve", "caps.list", "fs.directories", "thread.page", "thread.around", "thread.userMessage", "thread.preview", "thread.search":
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
	case p.out <- f:
		return true
	}
}
func (p *peer) writer() {
	defer p.Close()
	for {
		select {
		case <-p.done:
			return
		case f := <-p.out:
			if WriteFrame(p, f) != nil {
				return
			}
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
	Defaults       core.Settings `json:"defaults,omitzero"`
	DisabledModels []string      `json:"disabledModels,omitempty"`
	ID             string        `json:"id"`
	Harness        core.Harness  `json:"harness"`
	Name           string        `json:"name,omitempty"`
	Color          string        `json:"color,omitempty"`
}

func (s *Server) SetInstances(instances map[string]core.Instance, defaultID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultID = defaultID
	s.instances = make([]InstanceInfo, 0, len(instances))
	for _, id := range slices.Sorted(maps.Keys(instances)) {
		i := instances[id]
		s.instances = append(s.instances, InstanceInfo{
			ID: id, Harness: i.Harness, Name: i.Name, Color: i.Color, Defaults: i.Defaults, DisabledModels: i.DisabledModels,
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
	PreviewDir      *string               `json:"previewDir,omitempty"`
	Hidden          bool                  `json:"hidden,omitempty"`
	Mode            string                `json:"mode,omitempty"`
	Thread          core.ThreadID         `json:"thread"`
	Offset          int                   `json:"offset,omitempty"`
	Before          int64                 `json:"before,omitempty"`
	Seq             int64                 `json:"seq,omitempty"`
	Cursor          int64                 `json:"cursor,omitempty,string"`
	Message         core.MessageID        `json:"message,omitempty"`
	Limit           int                   `json:"limit,omitempty"`
	Settings        *bus.SettingsPatch    `json:"settings,omitempty"`
	Name            string                `json:"name,omitempty"`
	Pinned          bool                  `json:"pinned"`
	Order           int                   `json:"order,omitempty"`
	RestoreReminder string                `json:"restoreReminder,omitempty"`
	Archived        bool                  `json:"archived"`
	Until           *string               `json:"until,omitempty"`
	Expected        *uint64               `json:"expected,omitempty"`
	Instance        string                `json:"instance,omitempty"`
	Cwd             string                `json:"cwd,omitempty"`
	Kinds           []core.CapabilityKind `json:"kinds,omitempty"`
	Server          string                `json:"server,omitempty"`
	Query           string                `json:"query,omitempty"`
	Key             string                `json:"key,omitempty"`
	Value           json.RawMessage       `json:"value,omitempty"`
	Version         string                `json:"version,omitempty"`
	Parts           json.RawMessage       `json:"parts,omitempty"`
	Turn            int                   `json:"turn,omitempty"`
	Request         string                `json:"request"`
	Reason          string                `json:"reason"`
	Resolution      core.Resolution       `json:"resolution"`
	Answers         []string              `json:"answers,omitempty"`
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
	case "status", "config.get", "thread.page", "thread.around", "thread.userMessage", "thread.preview", "thread.search", "request.read", "search", "caps.list", "fs.directories", "fs.search", "prefs.get", "draft.get":
		r, _ := p.execute(ctx, m)
		reply(r)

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
		threads := b.ThreadCount()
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
	case "thread.archiveMany":
		var a struct {
			Items    []bus.ArchiveItem `json:"items"`
			Archived *bool             `json:"archived"`
		}
		if err := json.Unmarshal(m.Args, &a); err != nil {
			return result(nil, err)
		}
		if a.Archived == nil {
			return result(nil, errors.New("archived required"))
		}
		return committed(true, b.ArchiveMany(a.Items, *a.Archived, m.ID))
	case "blob.put":
		return committed(p.storeBlob(m))
	}
	var a CommandArgs
	if err := json.Unmarshal(m.Args, &a); err != nil {
		return result(nil, err)
	}
	switch m.Op {
	case "request.read":
		return result(s.requestPage(a.Request, a.Offset))
	case "thread.page", "thread.around":
		return result(s.history(m.Op, a))
	case "thread.userMessage":
		return result(b.UserMessage(ctx, a.Thread, a.Seq, a.Mode))
	case "thread.preview":
		if _, _, err := b.Lookup(a.Thread); err != nil {
			return result(nil, err)
		}
		return result(s.DB.Preview(ctx, a.Thread))
	case "search":
		return result(b.Search(ctx, a.Query, a.Limit))
	case "thread.search":
		return result(b.SearchThread(ctx, a.Query, a.Thread, a.Cursor, a.Limit))
	case "thread.fork":
		return committed(b.Fork(a.Thread, bus.Fork{Seq: a.Seq, Mode: a.Mode, Expected: a.Expected}, m.ID))
	case "thread.promote":
		return committed(true, b.Promote(a.Thread, a.Expected, m.ID))
	case "thread.configure":
		if a.Settings == nil {
			return result(nil, errors.New("settings required"))
		}
		return committed(true, b.Configure(a.Thread, *a.Settings, m.ID))
	case "thread.rename":
		return committed(true, b.Rename(a.Thread, a.Name, m.ID))
	case "thread.pin":
		return committed(true, b.Pin(a.Thread, a.Pinned, a.Order, a.Expected, m.ID))
	case "thread.archive":
		return committed(true, b.Archive(a.Thread, bus.Archive{
			Archived: a.Archived, Expected: a.Expected, RestoreReminder: a.RestoreReminder,
		}, m.ID))
	case "thread.snooze":
		if a.Until == nil {
			return result(nil, errors.New("until required"))
		}
		return committed(true, b.Snooze(a.Thread, *a.Until, a.Expected, m.ID))
	case "caps.list":
		return result(s.capabilities(ctx, a))
	case "fs.directories":
		return result(readDirectories(ctx, s.Machine.Home, a.Cwd, a.Offset, a.Hidden))
	case "fs.search":
		return result(s.files.search(ctx, a.Cwd, a.Query, a.Limit))
	case "draft.get", "draft.put":
		if _, _, err := b.Lookup(a.Thread); err != nil {
			return result(nil, err)
		}
		if m.Op == "draft.get" {
			return result(s.DB.Draft(a.Thread, p.device))
		}
		if len(a.Parts) == 0 || a.Parts[0] != '[' || len(a.Parts) > bus.MaxMessage {
			return result(nil, errors.New("draft parts must be an array up to 256 KiB"))
		}
		var version string
		err := b.Persist(func(db *ledger.DB) error {
			var err error
			version, err = db.PutDraft(m.ID, a.Thread, p.device, ledger.Draft{Version: a.Version, Parts: a.Parts})
			return err
		})
		return committed(version, err)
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
	case "thread.stop":
		return committed(true, b.Stop(bus.User, a.Thread, a.Reason, m.ID))
	case "budget.reset":
		return committed(true, b.Reset(a.Thread, m.ID))
	case "thread.compact":
		return committed(true, b.Compact(a.Thread, a.Turn, m.ID))
	case "thread.retry":
		return committed(true, b.RetryInput(a.Thread, a.Message, a.Expected, m.ID))
	case "thread.steer":
		return committed(true, b.SteerQueued(a.Thread, a.Message, a.Turn, m.ID))
	case "thread.interrupt":
		if a.Turn <= 0 {
			return result(nil, errors.New("turn required"))
		}
		layer = "adapter"
		return result(true, b.Interrupt(ctx, a.Thread, a.Turn))
	case "request.resolve":
		layer = "adapter"
		saved, err := b.ResolveCommand(ctx, a.Request, a.Resolution, a.Answers, m.ID)
		r, _ := result(true, err)
		return r, saved
	default:
		return result(nil, fmt.Errorf("unknown command %q", m.Op))
	}
}

func (s *Server) capabilities(ctx context.Context, a CommandArgs) (capabilityPage, error) {
	q := core.ListQuery{Instance: core.Instance{ID: a.Instance}, Cwd: a.Cwd, Kinds: a.Kinds, Server: a.Server}
	if a.Thread != "" {
		if a.Instance != "" || a.Cwd != "" || a.PreviewDir != nil {
			return capabilityPage{}, errors.New("specify thread or instance and cwd")
		}
		t, session, err := s.Bus.Lookup(a.Thread)
		if err != nil {
			return capabilityPage{}, err
		}
		q.Instance.ID, q.Cwd, q.Session = t.Instance, t.Cwd, session
	} else if a.Instance == "" || a.Cwd == "" {
		return capabilityPage{}, errors.New("thread or instance and cwd required")
	}
	if a.PreviewDir != nil {
		if a.Instance != "claude" && a.Instance != "codex" {
			return capabilityPage{}, errors.New("preview requires a built-in client")
		}
		q.PreviewDir = a.PreviewDir
		q.Kinds = []core.CapabilityKind{core.CapModel, core.CapPermission}
	}
	list, err := s.Bus.Capabilities(ctx, q)
	if err != nil {
		return capabilityPage{}, err
	}
	return listPage(list, a.Name, a.Offset)
}

// Package claude speaks Claude Code's stream-json protocol over stdio.
package claude

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WAcry/lumi/internal/adapter/child"
	"github.com/WAcry/lumi/internal/core"
	"github.com/google/uuid"
)

type object = map[string]any

func envName(k string) string {
	if runtime.GOOS == "windows" {
		return strings.ToUpper(k)
	}
	return k
}

func environment(spec core.SessionSpec) ([]string, string) {
	var env []string
	var label, artifact, explicit bool
	dir := spec.Instance.ConfigDir
	for k := range spec.Instance.Env {
		if envName(k) == "CLAUDE_CODE_ENTRYPOINT" {
			explicit = true
		}
	}
	for _, kv := range spec.Env {
		k, v, _ := strings.Cut(kv, "=")
		switch envName(k) {
		case "NODE_OPTIONS", "DEBUG", "CLAUDE_AGENT_SDK_VERSION":
			continue
		case "CLAUDE_CONFIG_DIR":
			dir = v
			continue
		case "CLAUDE_CODE_ENTRYPOINT":
			v = strings.TrimSpace(v)
			if !explicit && (v == "" || v == "cli" || v == "mcp" || v == "local-agent" || strings.HasPrefix(v, "sdk") || strings.HasPrefix(v, "claude-")) {
				continue
			}
			label = true
		case "CLAUDE_CODE_ARTIFACT", "CLAUDE_CODE_DISABLE_ARTIFACT":
			artifact = true
		}
		env = append(env, kv)
	}
	if !label {
		env = append(env, "CLAUDE_CODE_ENTRYPOINT=lumi")
	}
	if !artifact {
		env = append(env, "CLAUDE_CODE_ARTIFACT=0")
	}
	// Flush the first input before a mid-turn crash can strand --resume.
	if getenv(env, "CLAUDE_CODE_EAGER_FLUSH") == "" {
		env = append(env, "CLAUDE_CODE_EAGER_FLUSH=1")
	}
	return env, dir
}

func getenv(env []string, key string) string {
	for i := len(env) - 1; i >= 0; i-- {
		k, v, _ := strings.Cut(env[i], "=")
		if envName(k) == key {
			return v
		}
	}
	return ""
}

func allowsBypass(env []string) bool { return os.Geteuid() != 0 || getenv(env, "IS_SANDBOX") == "1" }

func command(spec core.SessionSpec, id string) (*exec.Cmd, error) {
	env, dir := environment(spec)
	if dir == "" {
		home := cmp.Or(getenv(env, "HOME"), getenv(env, "USERPROFILE"))
		if home == "" {
			return nil, errors.New("claude: missing config and home directories in child environment")
		}
		dir = filepath.Join(home, ".claude")
	}
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(spec.Cwd, dir)
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	env = append(env, "CLAUDE_CONFIG_DIR="+dir)
	args := []string{"--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--include-partial-messages", "--replay-user-messages", "--thinking-display", "summarized"}
	if spec.NativeID != "" {
		args = append(args, "--resume", spec.NativeID)
	} else {
		if spec.Fork != nil {
			args = append(args, "--resume", spec.Fork.Session, "--fork-session", "--resume-session-at", spec.Fork.Point)
		}
		args = append(args, "--session-id", id)
	}
	if spec.MCPURL != "" {
		cfg, _ := json.Marshal(object{"mcpServers": object{"lumi": object{"type": "http", "url": spec.MCPURL}}})
		// Keep the per-thread secret out of process listings.
		path := filepath.Join(spec.StateDir, "claude-mcp.json")
		if err := os.WriteFile(path, cfg, 0600); err != nil {
			return nil, err
		}
		args = append(args, "--mcp-config", path, "--allowedTools", "mcp__lumi")
	}
	if spec.Instructions != "" {
		args = append(args, "--append-system-prompt", spec.Instructions)
	}
	if allowsBypass(env) {
		args = append(args, "--allow-dangerously-skip-permissions")
	}
	cmd := exec.Command(cmp.Or(spec.Instance.Binary, "claude"), append(args, spec.Instance.Args...)...)
	cmd.Dir, cmd.Env = spec.Cwd, env
	return cmd, nil
}

type submission struct {
	core.Input
	ack chan error
}

// A single loop owns the wire, pending inputs, requests and turn state.
// Submit waits for the echo outside that loop so tools can still be approved.
type session struct {
	adapter    *adapter
	spec       core.SessionSpec
	proc       *child.Process
	projects   string
	nativePath string
	id         atomic.Value
	background atomic.Bool
	events     chan core.Event
	wire       chan packet
	ops        chan func()
	stop, done chan struct{}
	stopOnce   sync.Once
	readErr    error // published by closing wire

	init                        inventory
	defaults, chosen, effective core.Settings
	pending                     map[string]*submission
	requests                    map[string]*approval
	tools                       map[string]core.ToolCall
	agents                      map[string]*agentTranscript
	backgroundAgents            map[string]bool
	agentPrompts                map[string]string
	lastAssistant               string
	turn, last, streamID        string
	offset, summaryOffset       int
	model                       string
	usage                       core.Usage
	lastUsage                   tokens
	interrupted                 bool
}

func (a *adapter) start(ctx context.Context, spec core.SessionSpec) (*session, error) {
	id := cmp.Or(spec.NativeID, uuid.NewString())
	cmd, err := command(spec, id)
	if err != nil {
		return nil, err
	}
	p, err := child.Start(cmd)
	if err != nil {
		return nil, err
	}
	s := &session{adapter: a, spec: spec, proc: p, projects: filepath.Join(getenv(cmd.Env, "CLAUDE_CONFIG_DIR"), "projects"),
		events: make(chan core.Event, 128), wire: make(chan packet), ops: make(chan func()), stop: make(chan struct{}), done: make(chan struct{}),
		pending: make(map[string]*submission), requests: make(map[string]*approval), tools: make(map[string]core.ToolCall)}
	s.id.Store(id)
	go s.read()
	if err := s.control(ctx, object{"subtype": "initialize"}, &s.init); err != nil {
		s.shutdown()
		return nil, err
	}
	return s, nil
}

func (a *adapter) Open(ctx context.Context, spec core.SessionSpec) (core.Session, error) {
	if err := trimReceipts(spec.StateDir); err != nil {
		return nil, err
	}
	s, err := a.start(ctx, spec)
	if err != nil {
		return nil, err
	}
	if err := s.settings(ctx); err != nil {
		s.shutdown()
		return nil, err
	}
	s.emit(core.Event{Kind: core.EvReady})
	go s.run()
	return s, nil
}

func (s *session) NativeID() string          { return s.id.Load().(string) }
func (s *session) Events() <-chan core.Event { return s.events }
func (s *session) Busy() bool                { return s.background.Load() }

func (s *session) emit(e core.Event) {
	e.At = time.Now()
	if e.Kind == core.EvReady {
		s.nativePath = ""
	}
	if s.nativePath == "" && (e.Kind == core.EvInput || e.Kind == core.EvTurnCompleted || e.Kind == core.EvReady && s.spec.NativeID != "") {
		s.nativePath, _ = s.transcript()
		e.NativePath = s.nativePath
	}
	if e.Agent == nil && (e.Kind == core.EvReady || e.Kind == core.EvTurnStarted) {
		v := s.effective
		e.Settings = &v
	}
	s.events <- e
}

func (s *session) read() {
	defer close(s.wire)
	decoder := json.NewDecoder(s.proc.Stdout)
	for {
		var msg packet
		if err := decoder.Decode(&msg); err != nil {
			s.readErr = fmt.Errorf("claude: %w %s", err, s.proc.Stderr())
			return
		}
		select {
		case s.wire <- msg:
		case <-s.stop:
			return
		}
	}
}

func (s *session) run() {
	var cause error
	defer func() {
		s.shutdown()
		for _, sub := range s.pending {
			sub.ack <- cmp.Or(cause, errClosed)
		}
		for id := range s.requests {
			s.resolved(id, nil)
		}
		e := core.Event{Kind: core.EvExited}
		if cause != nil {
			e.Error = cause.Error()
		}
		s.emit(e)
		close(s.events)
		close(s.done)
	}()
	for {
		select {
		case op := <-s.ops:
			op()
		case msg, ok := <-s.wire:
			if !ok {
				select {
				case <-s.stop:
					return
				default:
				}
				cause = s.readErr
				return
			}
			s.handle(msg)
		case <-s.stop:
			return
		}
	}
}

var errClosed = errors.New("claude session closed")

func (s *session) do(ctx context.Context, op func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	result := make(chan error, 1)
	select {
	case s.ops <- func() { result <- op() }:
		return <-result
	case <-s.done:
		return errClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *session) control(ctx context.Context, req object, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	id := uuid.NewString()
	if err := s.proc.WriteJSON(object{"type": "control_request", "request_id": id, "request": req}); err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.stop:
			return errClosed
		case msg, ok := <-s.wire:
			if !ok {
				return s.readErr
			}
			if msg.Type != "control_response" {
				s.handle(msg)
				continue
			}
			r := msg.Response
			if r.ID != id {
				continue
			}
			if r.Subtype == "error" {
				return fmt.Errorf("%w: claude %s: %s", core.ErrRejected, req["subtype"], r.Error)
			}
			if out != nil && len(r.Response) > 0 {
				return json.Unmarshal(r.Response, out)
			}
			return nil
		}
	}
}

func (s *session) Submit(ctx context.Context, in core.Input) error {
	sub := &submission{Input: in, ack: make(chan error, 1)}
	err := s.do(ctx, func() error {
		if in.Steer && !in.CanSteer(s.turn, s.chosen.Permission, s.effective.Permission) {
			return core.ErrBusy
		}
		if !in.Steer && (s.turn != "" || len(s.pending) != 0) {
			return core.ErrBusy
		}
		content, err := s.content(in)
		if err != nil {
			return fmt.Errorf("%w: %v", core.ErrRejected, err)
		}
		if !in.Steer {
			if err := s.configure(ctx, in.Settings); err != nil {
				return err
			}
			// An autonomous turn can start during a control round-trip.
			if s.turn != "" {
				return core.ErrBusy
			}
		}
		id := uuid.NewString()
		if err := s.record(id, in.Markers); err != nil {
			return err
		}
		msg := object{"type": "user", "uuid": id, "session_id": s.NativeID(), "parent_tool_use_id": nil,
			"message": object{"role": "user", "content": content}}
		if in.Origin != core.OriginUser {
			msg["origin"] = object{"kind": "channel", "server": "lumi"}
		}
		if in.Steer {
			msg["priority"] = "next"
		}
		if err := s.proc.WriteJSON(msg); err != nil {
			return err
		}
		s.pending[id] = sub
		return nil
	})
	if err != nil {
		return err
	}
	select {
	case err := <-sub.ack:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *session) Interrupt(ctx context.Context) error {
	return s.do(ctx, func() error {
		active := s.turn != "" || len(s.pending) != 0
		if !active && !s.Busy() {
			return nil
		}
		s.interrupted = active
		var r struct{ Cancelled []string }
		err := s.control(ctx, object{"subtype": "interrupt", "cancel_queued": true}, &r)
		for _, id := range r.Cancelled {
			s.unread(id)
		}
		if err != nil {
			s.interrupted = false
		}
		return err
	})
}

func (s *session) signalStop() {
	s.stopOnce.Do(func() { close(s.stop) })
}

func (s *session) shutdown() {
	s.signalStop()
	s.proc.Close()
}

func (s *session) Close(ctx context.Context) error {
	s.signalStop()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		s.proc.Kill()
		return ctx.Err()
	}
}

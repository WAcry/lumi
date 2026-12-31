// Package codex drives a private Codex app-server over stdio.
package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type adapter struct {
	mu        sync.Mutex
	instances map[string]*instance
}

func New() core.Adapter {
	return &adapter{instances: make(map[string]*instance)}
}

func (*adapter) Harness() core.Harness { return core.HarnessCodex }

// One loop owns the process, its RPCs and all mutable session state. Model
// turns run concurrently in Codex.
type instance struct {
	cfg      core.Instance
	env      []string
	ops      chan func()
	proc     *process
	sessions map[string]*session
}

func (a *adapter) instance(spec core.SessionSpec) *instance {
	a.mu.Lock()
	defer a.mu.Unlock()
	id := spec.Instance.ID
	// Existing sessions retain their loop. A new account must never inherit
	// the previous account's app-server, even if it reuses the same id.
	if i := a.instances[id]; i != nil {
		old, next := i.cfg, spec.Instance
		if old.ConfigDir == next.ConfigDir && old.Binary == next.Binary &&
			slices.Equal(old.Args, next.Args) && maps.Equal(old.Env, next.Env) {
			return i
		}
	}
	i := &instance{
		cfg: spec.Instance, env: slices.Clone(spec.Env),
		ops: make(chan func()), sessions: make(map[string]*session),
	}
	a.instances[id] = i
	go i.run()
	return i
}

func (i *instance) do(ctx context.Context, f func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	done := make(chan error, 1)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case i.ops <- func() { done <- f() }:
		return <-done
	}
}

func (i *instance) run() {
	for {
		var wire <-chan packet
		if p := i.proc; p != nil {
			for _, msg := range p.queue {
				i.dispatch(msg)
			}
			p.queue = nil
			if len(i.sessions) == 0 {
				p.close()
				i.proc = nil
			} else {
				wire = p.wire
			}
		}
		select {
		case op := <-i.ops:
			op()
		case msg, ok := <-wire:
			if ok {
				i.dispatch(msg)
			} else {
				i.restart()
			}
		}
	}
}

func (i *instance) restart() {
	cause := i.proc.err
	i.proc.close()
	for _, s := range i.sessions {
		s.interrupted(cause)
		s.emit(core.Event{Kind: core.EvNotice, Text: cause.Error() + ". Restarting Codex."})
	}
	ctx := context.Background()
	var err error
	i.proc, err = i.launch(ctx)
	for _, s := range i.sessions {
		if err != nil {
			s.exit(err)
		} else if err := s.open(ctx); err != nil {
			s.exit(err)
		}
	}
}

type session struct {
	instance *instance
	spec     core.SessionSpec
	events   chan core.Event

	path        string
	latestTurn  string            // retained even after completion
	finals      map[string]string // unfinished turns, including those with no answer yet
	reviewID    string            // interrupt target: outer review until the delegate starts
	active      bool
	children    map[string]childTurn // owned until closed or unloaded, including idle children
	commands    map[string]bool      // running commandExecution items, across turn boundaries
	background  atomic.Bool
	offsets     map[string]int
	summaries   map[string]*summaryStream
	summaryMode string
	inputs      []*submission
	requests    map[string]*request
	usage       core.Usage
	effective   core.Settings
	servers     map[string]string
}

func (a *adapter) Open(ctx context.Context, spec core.SessionSpec) (core.Session, error) {
	i := a.instance(spec)
	s := &session{instance: i, spec: spec, events: make(chan core.Event, 128), finals: make(map[string]string),
		children: make(map[string]childTurn), offsets: make(map[string]int), requests: make(map[string]*request)}
	open := func() error {
		if i.sessions[spec.NativeID] != nil {
			return fmt.Errorf("codex thread %s already open", spec.NativeID)
		}
		if i.proc == nil {
			p, err := i.launch(ctx)
			if err != nil {
				return err
			}
			i.proc = p
		}
		return s.open(ctx)
	}
	// Unsubscribe is acknowledged before Codex finishes evicting a thread
	// from a shared server. Retry only its explicit resume rejection, outside
	// the instance loop so other threads can continue to use the server.
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	for {
		err := i.do(ctx, open)
		if err == nil {
			return s, nil
		}
		if spec.NativeID == "" || !strings.Contains(err.Error(), "is closing; retry thread/resume") {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func (s *session) open(ctx context.Context) error {
	spec := s.spec
	s.summaryMode = ""
	// Lumi already waited for idleness. Drop the native runtime when its
	// last client unsubscribes, even if sibling sessions keep Codex alive.
	config := object{"thread_unload_delay_secs": 0}
	if spec.MCPURL != "" {
		config["mcp_servers.lumi.url"] = spec.MCPURL
		// Unannotated MCP tools need approval, and approval_policy=never
		// rejects them outright unless the sandbox is full access.
		config["mcp_servers.lumi.default_tools_approval_mode"] = "approve"
	}
	params := object{"config": config}
	if spec.Cwd != "" {
		params["cwd"] = spec.Cwd
	}
	if _, err := s.overrides(ctx, params, spec.Settings, true); err != nil {
		return err
	}
	if effort, ok := params["effort"]; ok {
		delete(params, "effort")
		config["model_reasoning_effort"] = effort
	}
	method := "thread/start"
	if spec.NativeID != "" {
		method = "thread/resume"
		params["threadId"] = spec.NativeID
		params["excludeTurns"] = true
	} else if spec.Fork != nil {
		method = "thread/fork"
		params["threadId"] = spec.Fork.Session
		params["lastTurnId"] = spec.Fork.Point
		params["excludeTurns"] = true
	}
	var result struct {
		nativeSettings
		Thread struct{ ID, HistoryMode, Path string }
	}
	if err := s.instance.proc.call(ctx, method, params, &result); err != nil {
		return err
	}
	id := result.Thread.ID
	if id == "" || (spec.NativeID != "" && id != spec.NativeID) || (method == "thread/fork" && id == spec.Fork.Session) {
		return fmt.Errorf("codex %s: unexpected thread id %q", method, id)
	}
	if spec.NativeID != "" {
		// A successful resume can race the old runtime's thread/closed.
		// Notifications read before the RPC result are still in the queue.
		p := s.instance.proc
		p.queue = slices.DeleteFunc(p.queue, func(msg packet) bool {
			var n struct{ ThreadID string }
			return msg.Method == "thread/closed" && json.Unmarshal(msg.Params, &n) == nil && n.ThreadID == id
		})
	} else {
		// A newly allocated thread has no rollout until its first input.
		// Hydrating the empty paginated history makes Codex persist it now,
		// so a crash before Submit can still resume this exact ID.
		if result.Thread.HistoryMode == "paginated" {
			p := s.instance.proc
			if err := p.call(ctx, "thread/read", object{"threadId": id, "includeTurns": true}, nil); err != nil {
				_ = p.call(ctx, "thread/unsubscribe", object{"threadId": id}, nil)
				return err
			}
		}
		s.spec.NativeID = id
	}
	s.path = result.Thread.Path
	s.instance.sessions[id] = s
	clear(s.commands)
	s.background.Store(false)
	s.servers = make(map[string]string)
	s.effective = result.settings()
	s.emit(core.Event{Kind: core.EvReady, NativePath: result.Thread.Path})
	return nil
}

func (s *session) NativeID() string          { return s.spec.NativeID }
func (s *session) Busy() bool                { return s.background.Load() }
func (s *session) Events() <-chan core.Event { return s.events }

func (s *session) emit(e core.Event) {
	if e.Agent == nil && (e.Kind == core.EvReady || e.Kind == core.EvTurnStarted) {
		settings := s.effective
		e.Settings = &settings
	}
	e.At = time.Now()
	s.events <- e
}

var errClosed = errors.New("codex session closed")

func (s *session) do(ctx context.Context, f func(*process) error) error {
	return s.instance.do(ctx, func() error {
		if s.instance.sessions[s.NativeID()] != s {
			return errClosed
		}
		return f(s.instance.proc)
	})
}

type submission struct {
	core.Input
	turn, clientID string
	command        bool
	ack            chan error
}

func (s *session) Submit(ctx context.Context, in core.Input) error {
	sub := &submission{Input: in, ack: make(chan error, 1)}
	sub.Markers = slices.Clone(in.Markers)
	err := s.do(ctx, func(p *process) error {
		method, cmd, err := commandRPC(in)
		if err != nil {
			return err
		}
		turn := s.currentTurn()
		if in.Steer && (method != "" || s.reviewID != "" || !in.CanSteer(turn, s.spec.Settings.Permission, s.effective.Permission)) {
			return core.ErrBusy
		}
		if !in.Steer && (s.active || turn != "" || len(s.inputs) > 0) {
			return core.ErrBusy
		}
		params := object{}
		next := s.effective
		if !in.Steer {
			next, err = s.overrides(ctx, params, in.Settings, false)
			if err != nil {
				return err
			}
		}
		if method != "" {
			return s.runCommand(ctx, p, sub, method, cmd, params, next)
		}
		params["threadId"] = s.NativeID()
		// Codex deduplicates unchanged entries across turns and resumes.
		if text := s.spec.Instructions; text != "" {
			params["additionalContext"] = object{"lumi": object{"kind": "application", "value": text}}
		}
		if in.Origin == core.OriginUser {
			params["input"] = structuredInput(in)
			// Preserve the original text. Codex persists this opaque ID
			// alongside the message, including on a steer.
			ids := make([]string, len(in.Markers))
			for n, marker := range in.Markers {
				ids[n] = string(marker)
			}
			sub.clientID = strings.Join(ids, ",")
			if sub.clientID != "" {
				params["clientUserMessageId"] = sub.clientID
			}
		} else {
			params["input"] = []object{}
			params["toolOutput"] = object{"name": "thread_message", "namespace": "lumi",
				"kind": "delegation", "retain": true, "output": in.Text}
		}
		if in.Steer && in.Origin == core.OriginUser {
			// The server enforces the precondition even if the turn ends
			// between the local check and the RPC. Only turn/start accepts
			// the toolOutput used to attribute messages from other agents.
			params["expectedTurnId"] = turn
			var result struct{ TurnID string }
			if err := p.call(ctx, "turn/steer", params, &result); err != nil {
				var rpcErr *rpcError
				if errors.As(err, &rpcErr) && rpcErr.code == -32600 {
					return core.ErrBusy // rejected before submission
				}
				return err
			}
			sub.turn = result.TurnID
		} else {
			if !in.Steer {
				// Some models do not request summaries unless the client opts in.
				// Honor a user's preference, including an explicit "none".
				if s.summaryMode == "" {
					if cfg, err := p.configuration(ctx, s.spec.Cwd); err == nil {
						s.summaryMode = cmp.Or(cfg.Summary, "auto")
					}
				}
				if s.summaryMode != "" {
					params["summary"] = s.summaryMode
				}
			}
			var result struct{ Turn struct{ ID string } }
			if err := p.call(ctx, "turn/start", params, &result); err != nil {
				return err
			}
			sub.turn = result.Turn.ID
		}
		if sub.turn == "" {
			return errors.New("codex submission: missing turn id")
		}
		if !in.Steer {
			s.spec.Settings, s.effective = in.Settings, next
		}
		s.inputs = append(s.inputs, sub)
		return nil
	})
	if err != nil {
		return err
	}
	// A successful submission can still be waiting for a tool boundary.
	// Keep the instance loop free to handle approvals and interrupt.
	select {
	case err := <-sub.ack:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *session) Interrupt(ctx context.Context) error {
	return s.do(ctx, func(p *process) error {
		return s.stop(ctx, p, false)
	})
}

func (s *session) stop(ctx context.Context, p *process, closing bool) error {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	id := cmp.Or(s.reviewID, s.currentTurn())
	if id == "" && len(s.inputs) > 0 {
		id = s.inputs[0].turn // turn/start returned before turn/started
	}
	var calls []rpc
	if id != "" {
		calls = append(calls, rpc{params: object{"threadId": s.NativeID(), "turnId": id}})
	}
	sent := make(map[string]string)
	unsubscribed := make(map[string]bool)
	var unsub context.Context
	var err error
	// Each batch can reveal more child turns. Keep the original deadline.
	for {
		if ctx.Err() == nil {
			for child, turn := range s.children {
				if id, ok := sent[child]; turn.active && (!ok || id != turn.id) {
					sent[child] = turn.id
					calls = append(calls, rpc{params: object{"threadId": child, "turnId": turn.id}})
				}
			}
		}
		if len(calls) > 0 {
			err = errors.Join(err, s.interruptBatch(ctx, p, calls))
			calls = nil
			continue
		}
		if !closing {
			break
		}
		if unsub == nil {
			var cancel context.CancelFunc
			unsub, cancel = context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			calls = append(calls, rpc{params: object{"threadId": s.NativeID()}})
		}
		// V1 children retain their own subscriptions on a shared server.
		for child := range s.children {
			if !unsubscribed[child] {
				calls = append(calls, rpc{params: object{"threadId": child}})
				unsubscribed[child] = true
			}
		}
		if len(calls) == 0 {
			break
		}
		p.batch(unsub, "thread/unsubscribe", calls)
		for _, call := range calls {
			err = errors.Join(err, call.err)
		}
		calls = nil
		s.drain(p)
	}
	for child, turn := range s.children {
		// A startup interrupt (empty turn ID) only confirms submission.
		if turn.active && (turn.id == "" || sent[child] != turn.id) {
			err = errors.Join(err, fmt.Errorf("could not confirm stop of Codex thread %s", child))
		}
	}
	return err
}

func (s *session) interruptBatch(ctx context.Context, p *process, calls []rpc) error {
	// Write every interrupt before waiting, even if the parent is in wait_agent.
	p.batch(ctx, "turn/interrupt", calls)
	// The server can return the parent's completion before the child's
	// cancellation. Withdraw already-confirmed approvals before publishing
	// that completion. Never touch another turn or a failed interrupt.
	for _, call := range calls {
		thread, turn := call.params["threadId"].(string), call.params["turnId"].(string)
		if call.err == nil && thread != s.NativeID() && turn != "" {
			s.clearRequests(thread, turn)
		}
	}
	s.drain(p)
	var err error
	for _, call := range calls {
		if call.err == nil {
			continue
		}
		thread := call.params["threadId"].(string)
		if thread != s.NativeID() {
			if turn := s.children[thread]; !turn.active || turn.id != call.params["turnId"] {
				continue // already ended or replaced during the RPC
			}
			if strings.Contains(call.err.Error(), "no active turn to interrupt") {
				s.endChild(thread, "")
				continue
			}
		}
		err = errors.Join(err, fmt.Errorf("could not confirm stop of Codex thread %s: %w", thread, call.err))
	}
	return err
}

func (s *session) Contains(ctx context.Context, marker core.MessageID) (bool, error) {
	if data, err := os.ReadFile(s.receipt(marker)); err == nil {
		if string(data) == "confirmed" {
			return true, nil
		}
		return false, fmt.Errorf("codex command %s may already have run; check the thread before retrying", marker)
	} else if !os.IsNotExist(err) {
		return false, err
	}
	var found bool
	err := s.do(ctx, func(p *process) error {
		var r struct{ Thread struct{ Turns []turn } }
		err := p.call(ctx, "thread/read", object{"threadId": s.NativeID(), "includeTurns": true}, &r)
		if err != nil {
			// Codex delays creating an on-disk rollout until the first input.
			if strings.Contains(err.Error(), "is not materialized yet") {
				return nil
			}
			return err
		}
		for _, t := range r.Thread.Turns {
			for _, item := range t.Items {
				if item.contains(marker) {
					found = true
					return nil
				}
			}
		}
		return nil
	})
	return found, err
}

func (s *session) Close(ctx context.Context) error {
	// A sibling's RPC may occupy the loop longer than the shutdown grace
	// period. Never abandon our slot in sessions: a queued resume needs it.
	err := s.do(context.WithoutCancel(ctx), func(p *process) error {
		if ctx.Err() != nil {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
		}
		err := s.stop(ctx, p, true)
		if len(s.instance.sessions) == 1 {
			// Finish graceful shutdown before the bus can stop lumid.
			p.close()
			s.instance.proc = nil
		}
		s.exit(nil)
		return err
	})
	if err == errClosed {
		return nil
	}
	return err
}

func (s *session) exit(err error) {
	delete(s.instance.sessions, s.NativeID())
	s.interrupted(errClosed)
	e := core.Event{Kind: core.EvExited}
	if err != nil {
		e.Error = err.Error()
	}
	s.emit(e)
	close(s.events)
}

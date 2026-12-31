// Package fake provides controllable sessions for the bus tests. Echo mode is
// also usable from the CLI when LUMI_FAKE=1.
package fake

import (
	"context"
	"slices"
	"strings"
	"sync"

	"github.com/WAcry/lumi/internal/core"
)

const Harness core.Harness = "fake"

type Adapter struct {
	Echo   bool
	Opened chan *Session
	Has    func(core.MessageID) (bool, error)
}

func (a *Adapter) Harness() core.Harness { return Harness }
func (a *Adapter) List(_ context.Context, q core.ListQuery) (core.Listing, error) {
	list := core.Listing{Items: []core.Capability{}}
	for _, item := range []core.Capability{
		{Kind: core.CapModel, Name: "echo", DefaultEffort: "low", Efforts: []string{"low", "high"}, Default: true},
		{Kind: core.CapModel, Name: "echo-plus", DefaultEffort: "low", Efforts: []string{"low", "high"}},
		{Kind: core.CapPermission, Name: "ask", Default: true},
		{Kind: core.CapPermission, Name: "edits"},
		{Kind: core.CapPermission, Name: "auto"},
		{Kind: core.CapPermission, Name: "full"},
		{Kind: core.CapSkill, Name: "review", Path: "skills/review/SKILL.md", Scope: "project", Description: "检查变更中的错误、回归和测试遗漏，按影响范围排序。"},
		{Kind: core.CapCommand, Name: "compact", Scope: "builtin"},
		{Kind: core.CapServer, Name: "demo"},
		{Kind: core.CapTool, Name: "lookup", Server: "demo", Description: "按订单号查找发货明细。"},
	} {
		if len(q.Kinds) > 0 && !slices.Contains(q.Kinds, item.Kind) {
			continue
		}
		if item.Kind == core.CapTool {
			if q.Server != "" && q.Server != item.Server {
				continue
			}
			if q.Session == nil {
				list.Partial = true
				continue
			}
		}
		list.Items = append(list.Items, item)
	}
	return list, nil
}

func effective(s core.Settings) *core.Settings {
	if s.Model == "" {
		s.Model = "echo"
	}
	if s.Effort == "" {
		s.Effort = "low"
	}
	if s.Permission == "" {
		s.Permission = core.PermissionAsk
	}
	return &s
}

func (a *Adapter) Open(ctx context.Context, spec core.SessionSpec) (core.Session, error) {
	s := &Session{Spec: spec, adapter: a, events: make(chan core.Event, 32), Inputs: make(chan core.Input, 32), Resolved: make(chan core.Resolution, 8)}
	if a.Opened != nil {
		select {
		case a.Opened <- s:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if a.Echo {
		s.Emit(core.Event{Kind: core.EvReady, Settings: effective(spec.Settings)})
	}
	return s, nil
}

type Session struct {
	Spec     core.SessionSpec
	adapter  *Adapter
	events   chan core.Event
	Inputs   chan core.Input
	Resolved chan core.Resolution
	mu       sync.Mutex
	closed   bool
	stop     context.CancelFunc
	prompt   string
}

func (s *Session) NativeID() string {
	if s.Spec.NativeID != "" {
		return s.Spec.NativeID
	}
	return "fake-" + string(s.Spec.Thread)
}
func (s *Session) Events() <-chan core.Event { return s.events }
func (s *Session) Emit(e core.Event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	if e.Kind == core.EvTurnCompleted && e.Outcome == core.OutcomeDone && e.ForkPoint == "" {
		e.ForkPoint = string(core.NewMessageID())
	}
	s.events <- e
	if e.Kind == core.EvExited {
		s.closed = true
		close(s.events)
	}
}
func (s *Session) Submit(ctx context.Context, in core.Input) error {
	if !s.adapter.Echo {
		select {
		case s.Inputs <- in:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if in.Text == "script:stream" || strings.HasPrefix(in.Text, "script:long ") {
		s.mu.Lock()
		ctx, s.stop = context.WithCancel(ctx)
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			s.stop()
			s.stop = nil
			s.mu.Unlock()
		}()
	}
	if !in.Steer {
		s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: in.Origin, Settings: effective(in.Settings)})
	}
	s.Emit(core.Event{Kind: core.EvInput, Markers: in.Markers, Origin: in.Origin, Text: in.Text})
	if len(in.Parts) == 1 && in.Parts[0].Kind == core.PartCommand && in.Parts[0].Name == "compact" {
		s.Emit(core.Event{Kind: core.EvCompacted})
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone})
		return nil
	}
	if strings.HasPrefix(in.Text, "script:") && s.script(ctx, in.Text) {
		return nil
	}
	s.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "echo", Text: in.Text})
	s.Emit(core.Event{Kind: core.EvMessage, ItemID: "echo", Text: in.Text})
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: in.Text})
	return nil
}
func (s *Session) Interrupt(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stop != nil {
		s.stop()
		return nil
	}
	if !s.closed {
		if s.prompt != "" {
			s.events <- core.Event{Kind: core.EvRequestResolved, Request: &core.Request{ID: s.prompt}}
			s.prompt = ""
		}
		s.events <- core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted}
	}
	return nil
}
func (s *Session) Resolve(_ context.Context, id string, r core.Resolution) error {
	if !s.adapter.Echo {
		s.Resolved <- r
	}
	s.mu.Lock()
	s.prompt = ""
	s.mu.Unlock()
	s.Emit(core.Event{Kind: core.EvRequestResolved, Request: &core.Request{ID: id}, Resolution: &r})
	if s.adapter.Echo && strings.HasPrefix(id, "script-") {
		s.receipt(r)
	}
	return nil
}
func (s *Session) Contains(_ context.Context, id core.MessageID) (bool, error) {
	if s.adapter.Has != nil {
		return s.adapter.Has(id)
	}
	return false, nil
}
func (s *Session) Close(context.Context) error { s.Emit(core.Event{Kind: core.EvExited}); return nil }

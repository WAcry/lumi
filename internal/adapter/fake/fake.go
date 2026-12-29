// Package fake provides controllable sessions for the bus tests. Echo mode is
// also usable from the CLI when LUMI_FAKE=1.
package fake

import (
	"context"
	"github.com/WAcry/lumi/internal/core"
	"sync"
)

const Harness core.Harness = "fake"

type Adapter struct {
	Echo   bool
	Opened chan *Session
	Has    func(core.MessageID) (bool, error)
}

func (a *Adapter) Harness() core.Harness { return Harness }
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
		s.Emit(core.Event{Kind: core.EvReady})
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
	s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: in.Origin})
	s.Emit(core.Event{Kind: core.EvInput, Markers: in.Markers, Origin: in.Origin, Text: in.Text})
	s.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "echo", Text: in.Text})
	s.Emit(core.Event{Kind: core.EvMessage, ItemID: "echo", Text: in.Text})
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: in.Text})
	return nil
}
func (s *Session) Interrupt(context.Context) error {
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
	return nil
}
func (s *Session) Resolve(_ context.Context, id string, r core.Resolution) error {
	if !s.adapter.Echo {
		s.Resolved <- r
	}
	s.Emit(core.Event{Kind: core.EvRequestResolved, Request: &core.Request{ID: id}})
	return nil
}
func (s *Session) Contains(_ context.Context, id core.MessageID) (bool, error) {
	if s.adapter.Has != nil {
		return s.adapter.Has(id)
	}
	return false, nil
}
func (s *Session) Close(context.Context) error { s.Emit(core.Event{Kind: core.EvExited}); return nil }
func (s *Session) Terminal() core.Terminal     { return nil }

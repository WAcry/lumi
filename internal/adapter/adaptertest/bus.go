//go:build e2e

// Package adaptertest runs a real adapter behind the bus and a temporary ledger.
package adaptertest

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type Thread struct {
	*testing.T
	*bus.Bus
	ID   core.ThreadID
	db   *ledger.DB
	path string
	spec core.SessionSpec
	idle time.Duration
}

func Start(t *testing.T, a core.Adapter, spec core.SessionSpec, text string) *Thread {
	t.Helper()
	return StartWithIdleUnload(t, a, spec, text, 0)
}

func StartWithIdleUnload(t *testing.T, a core.Adapter, spec core.SessionSpec, text string, idle time.Duration) *Thread {
	t.Helper()
	h := &Thread{T: t, spec: spec, idle: idle, path: filepath.Join(t.TempDir(), "test.db")}
	h.Restart(a)
	t.Cleanup(func() { h.Close(); h.db.Close() })
	id, err := h.Create(bus.User, bus.Spawn{Task: text, Cwd: spec.Cwd, Model: spec.Settings.Model, Effort: spec.Settings.Effort}, "")
	if err != nil {
		t.Fatal(err)
	}
	h.ID = id
	return h
}

func (h *Thread) Restart(a core.Adapter) {
	h.Helper()
	if h.Bus != nil {
		h.Close()
		h.db.Close()
	}
	db, err := ledger.Open(h.path)
	if err != nil {
		h.Fatal(err)
	}
	h.db = db
	h.Bus, err = bus.Open(db, bus.Config{IdleUnload: h.idle, Instances: map[string]core.Instance{"test": {Harness: a.Harness()}}, Default: "test", Open: func(ctx context.Context, t bus.Thread) (core.Session, func(), error) {
		spec := h.spec
		spec.Thread, spec.NativeID, spec.Settings = t.ID, t.NativeID, t.Settings
		s, err := a.Open(ctx, spec)
		return s, nil, err
	}})
	if err != nil {
		h.Fatal(err)
	}
}

// Resume through delivery without restarting the daemon or replacing its ledger.
func (h *Thread) ResumeAfterIdle(first core.Session, text string) core.Session {
	h.Helper()
	thread, _ := h.Wait(func(t bus.Thread) bool { return !t.Loaded })
	if thread.State != ledger.Idle || thread.Problem != "" || thread.NativeID != first.NativeID() {
		h.Fatal("unexpected unload", thread)
	}
	h.Say(text)
	second := h.Idle(2)
	if first == second || second.NativeID() != first.NativeID() {
		h.Fatal("expected a fresh session with the same native ID")
	}
	var turns, inputs, unloads int
	for _, e := range h.History() {
		switch e.Kind {
		case core.EvInput:
			inputs++
		case core.EvTurnCompleted:
			turns++
		case core.EvUnloaded:
			unloads++
		case core.EvExited:
			h.Fatal("unexpected exit", e)
		}
	}
	if inputs != 2 || turns != 2 || unloads != 1 {
		h.Fatalf("history has %d inputs, %d turns, %d unloads", inputs, turns, unloads)
	}
	return second
}

// CancelChild verifies that stopping the thread or interrupting its turn
// also closes the native child's in-flight model request.
func (h *Thread) CancelChild(stop bool, child context.Context) {
	h.Helper()
	var err error
	if stop {
		err = h.Stop(bus.User, h.ID, "", "")
	} else {
		err = h.Interrupt(h.Context(), h.ID, 1)
	}
	if err != nil {
		h.Fatal(err)
	}
	select {
	case <-child.Done():
	case <-time.After(6 * time.Second):
		h.Fatal("native child survived cancellation")
	}
	if !stop {
		h.Wait(func(th bus.Thread) bool { return th.Held && th.State == ledger.Idle && len(th.Requests) == 0 })
	}
}

func (h *Thread) Say(text string) {
	h.Helper()
	if _, err := h.Send(bus.User, bus.Send{To: h.ID, Message: text}, ""); err != nil {
		h.Fatal(err)
	}
}

func (h *Thread) Wait(check func(bus.Thread) bool) (bus.Thread, core.Session) {
	h.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		state, s, err := h.Lookup(h.ID)
		if err != nil {
			h.Fatal(err)
		}
		if check(state) {
			return state, s
		}
		if state.Problem != "" || time.Now().After(deadline) {
			h.Fatalf("unexpected state %+v", state)
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func (h *Thread) Idle(turn int) core.Session {
	h.Helper()
	_, s := h.Wait(func(t bus.Thread) bool {
		return t.Loaded && t.Turn == turn && t.State == ledger.Idle && t.Problem == ""
	})
	return s
}

func (h *Thread) History() []core.Event {
	h.Helper()
	records, err := h.db.After("thread/"+string(h.ID), 0, 1000)
	if err != nil {
		h.Fatal(err)
	}
	events := make([]core.Event, len(records))
	for n, r := range records {
		if err := json.Unmarshal(r.Data, &events[n]); err != nil {
			h.Fatal(err)
		}
	}
	return events
}

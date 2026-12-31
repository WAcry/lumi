//go:build e2e

// Package adaptertest runs a real adapter behind the bus and a temporary ledger.
package adaptertest

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/mcp"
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

// ToolServer attaches a scoped Lumi endpoint to an independently driven CLI.
// Only the ledger's placeholder caller uses echo. Catalog requests go through
// the same adapter and isolated account as the CLI making the tool call.
func ToolServer(t *testing.T, a core.Adapter, spec core.SessionSpec) http.Handler {
	t.Helper()
	db, err := ledger.Open(filepath.Join(t.TempDir(), "tools.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	inst := spec.Instance
	inst.ID, inst.Harness = "test", a.Harness()
	b, err := bus.Open(db, bus.Config{
		Instances: map[string]core.Instance{inst.ID: inst}, Default: inst.ID,
		List: func(ctx context.Context, q core.ListQuery) (core.Listing, error) {
			q.Env = spec.Env
			return a.(core.Lister).List(ctx, q)
		},
		Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
			s, err := (&fake.Adapter{Echo: true}).Open(ctx, core.SessionSpec{Thread: th.ID})
			return s, nil, err
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	id, err := b.Create(bus.User, bus.Spawn{Task: "caller", Cwd: spec.Cwd}, "")
	if err != nil {
		t.Fatal(err)
	}
	return mcp.Handler(b, id)
}

// CheckDelegatedAsk exercises the same Create -> Open -> Submit path as
// thread_spawn. The target client is configured with a wider default.
func CheckDelegatedAsk(t *testing.T, a core.Adapter, spec core.SessionSpec) {
	t.Helper()
	h := &Thread{T: t}
	db, err := ledger.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h.db = db
	h.Bus, err = bus.Open(db, bus.Config{
		Instances: map[string]core.Instance{"parent": {Harness: fake.Harness}, "child": {Harness: a.Harness()}},
		Open: func(ctx context.Context, th bus.Thread) (core.Session, func(), error) {
			if th.Instance == "parent" {
				s, err := (&fake.Adapter{Echo: true}).Open(ctx, core.SessionSpec{Thread: th.ID, Settings: th.Settings})
				return s, nil, err
			}
			child := spec
			child.Thread, child.Settings = th.ID, th.Settings
			s, err := a.Open(ctx, child)
			return s, nil, err
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	parent, err := h.CreateUser(bus.UserSpawn{Spawn: bus.Spawn{Task: "parent", Harness: "parent", Cwd: spec.Cwd}, Permission: core.PermissionAsk}, "")
	if err != nil {
		t.Fatal(err)
	}
	h.ID, err = h.Create(parent, bus.Spawn{Task: "LUMI_DELEGATED", Harness: "child", Model: spec.Settings.Model, Effort: spec.Settings.Effort}, "")
	if err != nil {
		t.Fatal(err)
	}
	h.Idle(1)
	var ready, started bool
	for _, e := range h.History() {
		if e.Kind == core.EvReady || e.Kind == core.EvTurnStarted {
			if e.Settings == nil || e.Settings.Permission != core.PermissionAsk {
				t.Fatalf("%s inherited %+v, want ask", e.Kind, e.Settings)
			}
			ready = ready || e.Kind == core.EvReady
			started = started || e.Kind == core.EvTurnStarted
		}
	}
	if !ready || !started {
		t.Fatal("missing session or turn settings")
	}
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
		if t.Fork != nil {
			spec.StateDir = filepath.Join(spec.StateDir, string(t.ID))
			if err := os.MkdirAll(spec.StateDir, 0700); err != nil {
				return nil, nil, err
			}
			if t.Fork.Native.Session != "" {
				spec.Fork = &t.Fork.Native
			}
		}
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

// Native work is viewable in its own transcript without becoming a
// schedulable Lumi delegate or adding turns to the owner.
func (h *Thread) CheckAgent(result string) string {
	h.Helper()
	var id core.ThreadID
	h.Wait(func(bus.Thread) bool {
		for _, t := range h.Index().Threads {
			if t.NativeAgent && t.Parent == h.ID && t.State == ledger.Idle {
				id = t.ID
				return true
			}
		}
		return false
	})
	body, err := h.Read(bus.Read{Thread: id, Limit: 10})
	if err != nil || !strings.Contains(body, result) || strings.Contains(body, "PARENT_TEXT") {
		h.Fatalf("native history %q: %v", body, err)
	}
	if _, err = h.Send(bus.User, bus.Send{To: id, Message: "no"}, ""); err == nil {
		h.Fatal("accepted input for a native agent")
	}
	return body
}

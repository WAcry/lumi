package bus

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const idleDelay = 2 * time.Minute

func (r *rig) after(d time.Duration, id ID, loaded bool) Thread {
	r.Helper()
	synctest.Wait()
	time.Sleep(d)
	synctest.Wait()
	th, _, err := r.Lookup(id)
	check(r.T, err)
	if th.Loaded != loaded || th.Problem != "" {
		r.Fatalf("after %v want loaded=%t, got %+v", d, loaded, th)
	}
	return th
}

func (r *rig) deliveredOnce(s *fake.Session, marker core.MessageID) {
	r.Helper()
	in := r.input(s)
	if in.Steer || len(in.Markers) != 1 || in.Markers[0] != marker {
		r.Fatal(in)
	}
	ack(s, in)
	done(s, "continued")
	r.quiet(s)
	if len(r.adapter.Opened) != 0 || r.field(marker, "state") != ledger.Settled {
		r.Fatal("unexpected restart or pending delivery")
	}
}

func TestIdleUnloadResume(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		id, first, _ := r.begin(User)
		done(first, "first")
		activity := r.after(0, id, true).Activity
		check(r.T, failure(r.Archive(id, true, nil, "")))
		r.after(idleDelay-time.Second, id, true)
		th := r.after(time.Second, id, false)
		if th.State != ledger.Idle || !th.Archived || th.Activity != activity || th.NativeID != first.NativeID() {
			r.Fatal(th)
		}
		var unloaded, exited int
		check(r.T, r.db.QueryRow(`SELECT sum(data->>'kind'='unloaded'),sum(data->>'kind'='exited') FROM events WHERE topic=?`, "thread/"+string(id)).Scan(&unloaded, &exited))
		if unloaded != 1 || exited != 0 {
			r.Fatal(unloaded, exited)
		}
		marker := r.send(User, id, "resume")
		second := r.ready(id)
		if second.Spec.NativeID != first.NativeID() {
			r.Fatal("did not resume")
		}
		r.deliveredOnce(second, marker)
	})
}

func TestIdleUnloadDisabled(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = 0
		id, s, _ := r.begin(User)
		done(s, "")
		r.after(24*time.Hour, id, true)
	})
}

func TestIdleUnloadQuota(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		id, s, _ := r.begin(User)
		done(s, "")
		r.after(time.Minute, id, true)
		s.Emit(core.Event{Kind: core.EvUsage, InstanceWide: true})
		r.after(time.Minute, id, false)
	})
}

func TestIdleUnloadGuards(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		id := r.create(User)
		r.after(5*time.Hour, id, true) // starting
		s := r.ready(id)
		in := r.input(s)
		// A previous turn can finish while another input awaits EvInput.
		done(s, "")
		if th := r.after(5*time.Hour, id, true); th.State != ledger.Idle {
			r.Fatal(th)
		}
		ack(s, in)
		r.after(5*time.Hour, id, true) // running
		done(s, "")
		r.after(time.Minute, id, true)
		q := &core.Request{ID: "approval", Kind: core.RequestPermission}
		s.Emit(core.Event{Kind: core.EvRequest, Request: q})
		r.after(5*time.Hour, id, true)
		s.Emit(core.Event{Kind: core.EvRequestResolved, Request: q})
		r.after(time.Minute, id, true)
		s.Emit(core.Event{Kind: core.EvState, State: core.StateBusy})
		r.after(time.Hour, id, true)
		s.Emit(core.Event{Kind: core.EvState, State: core.StateIdle})
		r.after(idleDelay-time.Second, id, true)
		r.after(time.Second, id, false)
	})
}

func TestIdleUnloadQueued(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		root, s, _ := r.begin(User)
		done(s, "")
		var child ID
		for range concurrency {
			child, _, _ = r.begin(root)
		}
		marker := r.send(User, root, "queued")
		if th := r.after(2*idleDelay, root, true); th.State != ledger.Queued {
			r.Fatal(th)
		}
		check(r.T, r.Stop(User, child, "", ""))
		if in := r.input(s); len(in.Markers) != 1 || in.Markers[0] != marker {
			r.Fatal(in)
		}
	})
}

func TestIdleUnloadDuringDebounce(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = time.Second
		id, s, _ := r.begin(User)
		done(s, "")
		marker := r.send(id, id, "wait for debounce")
		r.after(debounce, id, true)
		r.deliveredOnce(s, marker)
		r.after(time.Second, id, false)
	})
}

type idleSession struct {
	core.Session
	busy             *atomic.Bool
	closing, release chan struct{}
}

func (s idleSession) Busy() bool { return s.busy.Load() }

func (s idleSession) Close(ctx context.Context) error {
	err := s.Session.Close(ctx)
	if s.closing != nil {
		close(s.closing)
		select {
		case <-s.release:
		case <-ctx.Done():
		}
	}
	return err
}

func (r *rig) idleProbe(closing, release chan struct{}) *atomic.Bool {
	busy := new(atomic.Bool)
	r.cfg.IdleUnload = idleDelay
	r.cfg.Open = func(ctx context.Context, t Thread) (core.Session, func(), error) {
		s, err := r.adapter.Open(ctx, core.SessionSpec{Thread: t.ID, NativeID: t.NativeID})
		wrapped := idleSession{s, busy, closing, release}
		closing, release = nil, nil
		return wrapped, nil, err
	}
	return busy
}

func TestIdleUnloadBackground(t *testing.T) {
	for _, mode := range []string{"finished", "silent"} {
		t.Run(mode, func(t *testing.T) {
			run(t, func(r *rig) {
				busy := r.idleProbe(nil, nil)
				id, s, _ := r.begin(User)
				busy.Store(true)
				done(s, "")
				r.after(3*time.Hour, id, true)
				s.Emit(core.Event{Kind: core.EvBackground})
				r.after(3*time.Hour, id, true)
				if mode == "finished" {
					busy.Store(false)
					s.Emit(core.Event{Kind: core.EvBackground})
				} else {
					r.after(time.Hour, id, true)
				}
				r.after(idleDelay-time.Second, id, true)
				r.after(time.Second, id, false)
			})
		})
	}
}

func TestIdleUnloadAtSend(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		id, s, _ := r.begin(User)
		done(s, "")
		var marker core.MessageID
		var err error
		time.AfterFunc(idleDelay, func() { marker, err = r.Send(User, Send{To: id, Message: "race"}, "") })
		time.Sleep(idleDelay)
		synctest.Wait()
		check(r.T, err)
		if len(r.adapter.Opened) != 0 {
			r.quiet(s)
			s = r.ready(id)
		}
		r.deliveredOnce(s, marker)
	})
}

func TestWorkDuringIdleClose(t *testing.T) {
	run(t, func(r *rig) {
		closing, release := make(chan struct{}), make(chan struct{})
		r.idleProbe(closing, release)
		id, old, _ := r.begin(User)
		done(old, "")
		r.after(idleDelay, id, false)
		<-closing
		marker := r.send(User, id, "during close")
		synctest.Wait()
		if len(r.adapter.Opened) != 0 {
			r.Fatal("opened before Close returned")
		}
		close(release)
		s := r.ready(id)
		if s.Spec.NativeID != old.NativeID() {
			r.Fatal("lost native ID")
		}
		r.deliveredOnce(s, marker)
	})
}

func TestViewsKeepIdleSessionsAndReopenWithoutATurn(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		id, first, _ := r.begin(User)
		done(first, "first")
		panes := []ID{id}
		activity := r.after(idleDelay-time.Second, id, true).Activity
		r.SetViews(nil, panes)
		r.SetViews(nil, panes)
		r.after(2*idleDelay, id, true)
		r.SetViews(panes, nil)
		r.after(2*idleDelay, id, true)
		r.SetViews(panes, nil)
		r.after(idleDelay-time.Second, id, true)
		r.after(time.Second, id, false)
		r.SetViews(nil, panes)
		r.SetViews(panes, panes)
		second := r.ready(id)
		// Archiving a warm view leaves its existing session alone.
		check(t, failure(r.Archive(id, true, nil, "")))
		if second.Spec.NativeID != first.NativeID() {
			r.Fatal("did not resume original session")
		}
		second.Emit(core.Event{Kind: core.EvState, State: core.StateIdle})
		second.Emit(core.Event{Kind: core.EvUsage})
		second.Emit(core.Event{Kind: core.EvNotice, Text: "startup warning"})
		th := r.after(3*idleDelay, id, true)
		records, err := r.db.After("thread/"+string(id), 0, 100)
		check(t, err)
		var last core.Event
		check(t, json.Unmarshal(records[len(records)-1].Data, &last))
		if last.Kind != core.EvNotice || last.Text != "startup warning" {
			r.Fatalf("lost warning on restore: %+v", last)
		}
		if th.State != ledger.Idle || !th.Archived || th.Activity != activity || th.Turn != 1 {
			r.Fatal(th)
		}
		r.quiet(second)
		r.deliveredOnce(second, r.send(User, id, "continue"))
	})
}

func TestArchivedViewsReadHistoryWithoutOpeningTheProvider(t *testing.T) {
	for _, action := range []string{"restore", "pin", "send"} {
		t.Run(action, func(t *testing.T) {
			run(t, func(r *rig) {
				id, first, _ := r.begin(User)
				done(first, "first")
				r.restart()
				check(t, failure(r.Archive(id, true, nil, "")))
				r.SetViews(nil, []ID{id})
				r.SetViews(nil, []ID{id})
				r.SetViews([]ID{id}, nil)
				before := r.after(time.Hour, id, false)
				if !before.Archived || before.Turn != 1 || r.live[id] != nil {
					r.Fatalf("opening history changed the session: %+v", before)
				}
				switch action {
				case "restore":
					check(t, failure(r.Archive(id, false, nil, "")))
				case "pin":
					check(t, failure(r.Pin(id, true, 1, nil, "")))
				}
				var second *fake.Session
				if action != "send" {
					second = r.ready(id)
					r.quiet(second)
					if th := r.after(0, id, true); th.Archived || th.Turn != 1 || th.Activity != before.Activity {
						r.Fatal(th)
					}
				}
				marker := r.send(User, id, "continue")
				if second == nil {
					second = r.ready(id)
				}
				if second.Spec.NativeID != first.NativeID() || r.summary(id).Archived {
					r.Fatal("did not resume the archived session")
				}
				r.deliveredOnce(second, marker)
			})
		})
	}
}

func TestViewsWarmFailureLeavesHistoryReadable(t *testing.T) {
	run(t, func(r *rig) {
		id, first, _ := r.begin(User)
		done(first, "first")
		r.restart()
		prior := r.after(0, id, false)
		open := r.cfg.Open
		r.cfg.Open = func(context.Context, Thread) (core.Session, func(), error) {
			return nil, nil, errors.New("offline")
		}
		r.SetViews(nil, []ID{id})
		th := r.after(time.Hour, id, false)
		if th.Activity != prior.Activity || th.State != ledger.Idle || th.Problem != "" {
			r.Fatal(th)
		}
		r.cfg.Open = open
		marker := r.send(User, id, "continue")
		r.deliveredOnce(r.ready(id), marker)
	})
}

func TestSendDuringRestoreReusesSession(t *testing.T) {
	run(t, func(r *rig) {
		id, first, _ := r.begin(User)
		done(first, "first")
		r.restart()
		r.SetViews(nil, []ID{id})
		marker := r.send(User, id, "continue")
		r.deliveredOnce(r.ready(id), marker)
	})
}

package bus

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestArchiveManyAndUndo(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "finished")
		fork, err := r.Fork(id, Fork{Mode: "branch"}, "")
		check(r.T, err)
		r.SetViews(nil, []ID{id})
		activity := r.summary(id).Activity
		time.Sleep(10 * 24 * time.Hour)
		var version uint64
		items := []ArchiveItem{{id, &version}, {fork, &version}}
		check(r.T, r.ArchiveMany(items, ""))
		r.restart()
		version++
		r.SetViews(nil, []ID{id})
		for _, item := range items {
			got := r.summary(item.Thread)
			if !got.Archived || !got.ArchivedAt.Equal(time.Now()) || got.TriageVersion != version {
				r.Fatal(got)
			}
		}
		time.Sleep(2 * 24 * time.Hour)
		restored, err := r.RestoreTriage([]TriageItem{{Thread: id, Expected: &version}, {Thread: fork, Expected: &version}}, "")
		check(r.T, err)
		if restored[id] != version+1 || restored[fork] != version+1 {
			r.Fatal(restored)
		}
		r.quiet(r.ready(id))
		r.SetViews([]ID{id}, nil)
		r.cfg.ArchiveAfterDays = 1
		check(r.T, r.AutoArchive())
		for _, item := range items {
			got := r.summary(item.Thread)
			if got.Archived || !got.ArchivedAt.IsZero() || got.TriageVersion != version+1 || !got.Activity.Equal(activity) {
				r.Fatal(got)
			}
		}
	})
}

func TestArchiveManyGuards(t *testing.T) {
	run(t, func(r *rig) {
		first, a, _ := r.begin(User)
		done(a, "done")
		reject := func(id ID) {
			r.Helper()
			items := []ArchiveItem{{first, new(r.summary(first).TriageVersion)}, {id, new(r.summary(id).TriageVersion)}}
			if err := r.ArchiveMany(items, ""); err != errNotIdle || r.summary(first).Archived || r.summary(id).Archived {
				r.Fatalf("err=%v index=%+v", err, r.Index())
			}
		}
		id, s, _ := r.begin(User)
		reject(id)
		child, worker, task := r.begin(id)
		done(worker, "work")
		done(s, "waiting")
		reject(id) // waiting for a reply
		r.reply(child, id, task, "result")
		reject(id) // reply in debounce
		time.Sleep(debounce)
		ack(s, r.input(s))
		done(s, "received")
		reject(child)
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(r.T, err)
		reject(side)
		check(r.T, failure(r.Pin(id, true, 1, nil, "")))
		reject(id)
		check(r.T, failure(r.Pin(id, false, 0, nil, "")))
		r.snooze(id, "forever")
		reject(id)
		r.snooze(id, "")
		agent := &core.Agent{ID: "worker"}
		s.Emit(core.Event{Kind: core.EvTurnStarted, Agent: agent})
		synctest.Wait()
		reject(id)
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Agent: agent, Outcome: core.OutcomeDone})
		ask(s, true)
		reject(id)
	})
}

func TestArchiveManyLimit(t *testing.T) {
	run(t, func(r *rig) {
		items := make([]ArchiveItem, 513)
		check(r.T, r.update(func(c *change) error {
			for i := range items {
				id := core.NewThreadID()
				c.put(Thread{ID: id, Root: id, State: ledger.Idle})
				items[i] = ArchiveItem{id, new(uint64)}
			}
			return nil
		}))
		if r.ArchiveMany(items, "") == nil || r.ArchiveMany(nil, "") == nil {
			r.Fatal("accepted an invalid batch size")
		}
		check(r.T, r.ArchiveMany(items[:512], ""))
		for i, item := range items {
			if r.state.Threads[item.Thread].Archived != (i < 512) {
				r.Fatal("wrong archive state at index", i)
			}
		}
	})
}

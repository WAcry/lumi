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
		check(r.T, r.ArchiveMany(items, true, ""))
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
		check(r.T, r.ArchiveMany(items, false, ""))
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
		reject := func(id ID, archived bool) {
			r.Helper()
			items := []ArchiveItem{{first, new(r.summary(first).TriageVersion)}, {id, new(r.summary(id).TriageVersion)}}
			err := r.ArchiveMany(items, archived, "")
			if err != errNotIdle || r.summary(first).Archived == archived || r.summary(id).Archived == archived {
				r.Fatalf("archive=%t err=%v index=%+v", archived, err, r.Index())
			}
		}
		id, s, _ := r.begin(User)
		reject(id, true)
		child, worker, task := r.begin(id)
		done(worker, "work")
		done(s, "waiting")
		reject(id, true) // waiting for a reply
		r.reply(child, id, task, "result")
		reject(id, true) // reply in debounce
		time.Sleep(debounce)
		ack(s, r.input(s))
		done(s, "received")
		reject(child, true)
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(r.T, err)
		reject(side, true)
		check(r.T, r.Pin(id, true, 1, nil, ""))
		reject(id, true)
		check(r.T, r.Pin(id, false, 0, nil, ""))
		r.snooze(id, "forever")
		reject(id, true)
		r.snooze(id, "")
		agent := &core.Agent{ID: "worker"}
		s.Emit(core.Event{Kind: core.EvTurnStarted, Agent: agent})
		synctest.Wait()
		reject(id, true)
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Agent: agent, Outcome: core.OutcomeDone})
		ask(s, true)
		reject(id, true)
		check(r.T, r.Stop(User, child, "", ""))
		for _, other := range []ID{first, child, side} {
			check(r.T, r.Archive(other, Archive{Archived: true}, ""))
		}
		reject(child, false)
		reject(side, false)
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
		if r.ArchiveMany(items, true, "") == nil || r.ArchiveMany(nil, true, "") == nil {
			r.Fatal("accepted an invalid batch size")
		}
		check(r.T, r.ArchiveMany(items[:512], true, ""))
		for i, item := range items {
			if r.state.Threads[item.Thread].Archived != (i < 512) {
				r.Fatal("wrong archive state at index", i)
			}
		}
	})
}

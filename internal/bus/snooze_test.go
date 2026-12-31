package bus

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func (r *rig) snooze(id ID, until string) {
	r.Helper()
	check(r.T, r.Snooze(id, until, "", ""))
}

func (r *rig) wantSnooze(id ID, want string) {
	r.Helper()
	if got := r.summary(id).SnoozedUntil; got != want {
		r.Fatalf("%s snoozedUntil = %q, want %q", id, got, want)
	}
}

func TestSnoozeDeadlineAndRestart(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "finished")
		before := r.summary(id)
		time.Sleep(time.Minute)
		at := time.Now().UTC().Add(time.Hour + 123*time.Millisecond)
		until := at.Format(time.RFC3339Nano)
		r.snooze(id, at.In(time.FixedZone("test", 19800)).Format(time.RFC3339Nano))
		r.wantSnooze(id, until)
		for _, bad := range []string{
			" ", "never", time.Now().UTC().Format(time.RFC3339Nano), before.Activity.Format(time.RFC3339Nano),
			"2099-01-01", "2099-01-01T00:00:00", "2099-02-29T00:00:00Z", "2099-01-01T00:00:00+24:00",
			"2099-01-01T1:00:00Z", "2099-01-01T00:00:00,5Z", "9999-12-31T23:59:59-01:00",
		} {
			if r.Snooze(id, bad, "", "") == nil {
				r.Fatalf("accepted %q", bad)
			}
		}
		r.restart()
		r.wantSnooze(id, until)
		time.Sleep(time.Until(at))
		r.restart()
		r.wantSnooze(id, until)
		if len(r.adapter.Opened) != 0 {
			r.Fatal("reminder opened a session")
		}
		panes := []ID{id}
		r.SetViews(nil, panes)
		resumed := r.ready(id)
		r.SetViews(panes, nil)
		r.SetViews(nil, panes)
		r.quiet(resumed)
		r.wantSnooze(id, until)
		check(r.T, r.Snooze(id, "", until, ""))
		r.wantSnooze(id, "")
		if got := r.summary(id); !got.Activity.Equal(before.Activity) || got.State != before.State || got.Turn != before.Turn {
			r.Fatal(got)
		}
	})
}

func TestSnoozeDuringDelivery(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		other, peer, _ := r.begin(User)
		r.snooze(id, "forever")
		r.snooze(other, "forever")
		s.Emit(core.Event{Kind: core.EvToolStarted})
		s.Emit(core.Event{Kind: core.EvToolCompleted, Error: "tool error"})
		s.Emit(core.Event{Kind: core.EvMessage, Text: "progress"})
		r.send(other, id, "update")
		done(peer, "complete")
		done(s, "done")
		ack(s, r.input(s))
		r.wantSnooze(id, "forever")
		r.wantSnooze(other, "forever")
		r.send(User, id, "queued")
		r.wantSnooze(id, "")
		// A delayed receipt for the earlier send must not cancel a newer reminder.
		r.snooze(id, "forever")
		done(s, "next")
		ack(s, r.input(s))
		done(s, "complete")
		r.wantSnooze(id, "forever")
		r.wantSnooze(other, "forever")
	})
}

func TestSnoozeQuestions(t *testing.T) {
	for _, async := range []bool{false, true} {
		run(t, func(r *rig) {
			id, s, _ := r.begin(User)
			r.snooze(id, "forever")
			key := ask(s, async)
			r.wantSnooze(id, "")
			r.snooze(id, "forever")
			if async {
				done(s, "waiting")
				r.restart()
			}
			if len(r.Index().Inbox) != 1 || r.Resolve(r.Context(), key, core.Resolution{}, nil) == nil {
				r.Fatal("lost question or accepted an invalid answer")
			}
			r.wantSnooze(id, "forever")
			check(r.T, r.Resolve(r.Context(), key, core.Resolution{}, []string{"Local", "faster"}))
			synctest.Wait()
			r.wantSnooze(id, "")
			if len(r.Index().Inbox) != 0 {
				r.Fatal("question still pending")
			}
		})
	}
}

func TestSnoozeCannotHideApproval(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		ask(s, true)
		r.snooze(id, "forever")
		until := time.Now().Add(time.Hour).Format(time.RFC3339)
		result := make(chan error, 1)
		go func() { result <- r.Snooze(id, until, "", "") }()
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestPermission, ID: "approve"}})
		<-result // Whichever arrived first, the pending approval must remain visible.
		synctest.Wait()
		r.wantSnooze(id, "")
		if len(r.Index().Inbox) != 2 || r.Snooze(id, "forever", "", "") == nil || r.Snooze(id, until, "", "") == nil {
			r.Fatal("hidden approval", r.Index())
		}
		r.snooze(id, "")
	})
}

func TestSnoozeFailures(t *testing.T) {
	run(t, func(r *rig) {
		for _, event := range []core.Event{
			{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed},
			{Kind: core.EvExited, Error: "offline"},
		} {
			id, s, _ := r.begin(User)
			r.snooze(id, "forever")
			s.Emit(event)
			synctest.Wait()
			r.wantSnooze(id, "")
			if got := r.summary(id); got.State != ledger.Failed || len(got.Inbox) != 1 {
				r.Fatal(got)
			}
		}
	})
}

func TestSnoozeArchiveTree(t *testing.T) {
	run(t, func(r *rig) {
		root, parent, _ := r.begin(User)
		child, s, task := r.begin(root)
		r.reply(child, root, task, "result")
		done(s, "result")
		done(parent, "")
		ack(parent, r.input(parent))
		done(parent, "")
		r.cfg.ArchiveAfterDays = 1
		until := time.Now().UTC().Add(3 * 24 * time.Hour).Format(time.RFC3339)
		r.snooze(child, until)
		for range 2 {
			time.Sleep(2 * 24 * time.Hour)
			check(r.T, r.AutoArchive())
			r.wantSnooze(child, until)
			r.wantSnooze(root, "")
			if r.summary(child).Archived || r.summary(root).Archived {
				r.Fatal("auto-archived a tree with a reminder")
			}
		}
		r.snooze(root, "forever")
		check(r.T, r.Archive(root, true, ""))
		for _, id := range []ID{root, child} {
			r.wantSnooze(id, "")
			if !r.summary(id).Archived || r.Snooze(id, "forever", "", "") == nil {
				r.Fatal("set reminder on archived thread")
			}
			r.snooze(id, "")
		}
		check(r.T, r.Archive(root, false, ""))
		check(r.T, r.AutoArchive())
		if !r.summary(root).Archived || !r.summary(child).Archived {
			r.Fatal("cleared reminder still blocks auto-archive")
		}
	})
}

func TestSnoozePinAndRevision(t *testing.T) {
	run(t, func(r *rig) {
		id, s, in := r.begin(User)
		done(s, "")
		r.snooze(id, "forever")
		check(r.T, r.Pin(id, true, 4, ""))
		r.wantSnooze(id, "")
		r.snooze(id, "forever")
		branch, err := r.Fork(id, 0, "branch", "")
		check(r.T, err)
		r.wantSnooze(id, "forever")
		r.wantSnooze(branch, "")
		seq, err := r.db.ContextSeq(id, in.Markers[0])
		check(r.T, err)
		edit, err := r.Fork(id, seq, "edit", "")
		check(r.T, err)
		r.wantSnooze(id, "")
		r.wantSnooze(edit, "")
		if !r.summary(id).Archived || !r.summary(edit).Pinned || r.summary(edit).Order != 4 {
			r.Fatal(r.Index())
		}
	})
}

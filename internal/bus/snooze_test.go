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
	check(r.T, failure(r.Snooze(id, until, nil, "")))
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
		version := r.summary(id).TriageVersion
		if version != 1 {
			r.Fatal("initial reminder version", version)
		}
		for _, bad := range []string{
			" ", "never", time.Now().UTC().Format(time.RFC3339Nano), before.Activity.Format(time.RFC3339Nano),
			"2099-01-01", "2099-01-01T00:00:00", "2099-02-29T00:00:00Z", "2099-01-01T00:00:00+24:00",
			"2099-01-01T1:00:00Z", "2099-01-01T00:00:00,5Z", "9999-12-31T23:59:59-01:00",
		} {
			if failure(r.Snooze(id, bad, nil, "")) == nil {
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
		if r.summary(id).TriageVersion != version {
			r.Fatal("restart, expiry or passive restore invalidated the reminder")
		}
		check(r.T, failure(r.Snooze(id, "", &version, "")))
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
		version := r.summary(id).TriageVersion
		s.Emit(core.Event{Kind: core.EvToolStarted})
		s.Emit(core.Event{Kind: core.EvToolCompleted, Error: "tool error"})
		s.Emit(core.Event{Kind: core.EvMessage, Text: "progress"})
		r.send(other, id, "update")
		done(peer, "complete")
		done(s, "done")
		ack(s, r.input(s))
		r.wantSnooze(id, "forever")
		r.wantSnooze(other, "forever")
		check(r.T, failure(r.Snooze(id, "forever", &version, "")))
		if got := r.summary(id).TriageVersion; got != version {
			r.Fatal("ordinary progress or an unchanged deadline invalidated the menu", got)
		}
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

func TestTriageVersionProtectsNewAttention(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		stale := func(version uint64) {
			r.Helper()
			if _, err := r.Snooze(id, "forever", &version, ""); err != errTriageChanged {
				r.Fatal("stale snooze", err)
			}
			if _, err := r.Archive(id, true, &version, ""); err != errTriageChanged {
				r.Fatal("stale archive", err)
			}
			if got := r.summary(id); got.Archived || got.SnoozedUntil != "" || got.TriageVersion != version+1 {
				r.Fatal(got)
			}
		}
		ask(s, true)
		stale(0)
		s.Emit(core.Event{Kind: core.EvRequestResolved, Request: &core.Request{ID: "req/1"}})
		synctest.Wait()
		stale(1)
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "offline"})
		synctest.Wait()
		stale(2)
		r.send(User, id, "retry")
		ack(s, r.input(s))
		stale(3) // The previous problem was cleared.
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
		go func() { result <- failure(r.Snooze(id, until, nil, "")) }()
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestPermission, ID: "approve"}})
		<-result // Whichever arrived first, the pending approval must remain visible.
		synctest.Wait()
		r.wantSnooze(id, "")
		if len(r.Index().Inbox) != 2 || failure(r.Snooze(id, "forever", nil, "")) == nil || failure(r.Snooze(id, until, nil, "")) == nil {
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

func TestNativeFailureMakesOnlyExistingRemindersDue(t *testing.T) {
	for _, until := range []string{"", "forever", "2099-01-01T00:00:00Z"} {
		run(t, func(r *rig) {
			owner, s, _ := r.begin(User)
			agent := &core.Agent{ID: "worker"}
			s.Emit(core.Event{Kind: core.EvTurnStarted, Agent: agent})
			synctest.Wait()
			var id ID
			for _, item := range r.Index().Threads {
				if item.NativeAgent && item.Parent == owner {
					id = item.ID
				}
			}
			if until != "" {
				r.snooze(id, until)
			}
			version := r.summary(id).TriageVersion
			time.Sleep(time.Minute)
			now := time.Now().UTC()
			failure := core.Event{Kind: core.EvTurnCompleted, Agent: agent, Outcome: core.OutcomeFailed, At: now.Add(-time.Second)}
			s.Emit(failure)
			synctest.Wait()
			if got := r.summary(id); got.State != ledger.Failed || got.TriageVersion != version+1 || len(got.Inbox) != 0 {
				r.Fatal(got)
			}
			if until == "" {
				r.wantSnooze(id, "")
			} else {
				r.wantSnooze(id, now.Format(time.RFC3339Nano))
			}
			r.wantSnooze(owner, "")
			r.snooze(id, "forever")
			s.Emit(failure)
			synctest.Wait()
			r.wantSnooze(id, "forever")
		})
	}
}

func TestManualArchiveAndUndoAreLocal(t *testing.T) {
	run(t, func(r *rig) {
		root, _, _ := r.begin(User)
		hidden, _, _ := r.begin(root)
		later, _, _ := r.begin(root)
		check(r.T, failure(r.Archive(hidden, true, nil, "")))
		r.snooze(later, "forever")
		r.snooze(root, "forever")
		hiddenVersion := r.summary(hidden).TriageVersion
		laterVersion := r.summary(later).TriageVersion
		childrenUnchanged := func() {
			r.Helper()
			if got := r.summary(hidden); !got.Archived || got.TriageVersion != hiddenVersion {
				r.Fatal("changed archived child", got)
			}
			if got := r.summary(later); got.Archived || got.SnoozedUntil != "forever" || got.TriageVersion != laterVersion {
				r.Fatal("changed child reminder", got)
			}
		}
		prior := r.summary(root)
		version := prior.TriageVersion
		check(r.T, failure(r.Archive(root, true, &version, "")))
		when := r.summary(root).ArchivedAt
		if got := r.summary(root); when.IsZero() || got.Activity != prior.Activity || got.Turn != prior.Turn {
			r.Fatal("archive changed session activity", got)
		}
		check(r.T, failure(r.Archive(root, true, nil, "")))
		if r.summary(root).ArchivedAt != when {
			r.Fatal("repeated archive moved a thread")
		}
		if got := r.summary(root); !got.Archived || got.SnoozedUntil != "" || got.TriageVersion != version+1 {
			r.Fatal(got)
		}
		childrenUnchanged()
		if failure(r.Snooze(root, "forever", nil, "")) == nil {
			r.Fatal("set reminder on archived thread")
		}
		r.snooze(root, "")
		version++
		check(r.T, failure(r.Archive(root, false, &version, "")))
		if !r.summary(root).ArchivedAt.IsZero() {
			r.Fatal("restore kept the old archive date")
		}
		childrenUnchanged()
		if got := r.summary(root); got.Archived || got.TriageVersion != version+1 {
			r.Fatal(got)
		}
		check(r.T, failure(r.Archive(root, true, nil, "")))
		check(r.T, failure(r.Archive(hidden, false, &hiddenVersion, "")))
		if !r.summary(root).Archived || r.summary(hidden).Archived {
			r.Fatal("restoring a child changed its parent", r.Index())
		}
		r.wantSnooze(later, "forever")
	})
}

func TestSnoozeProtectsTreeFromAutoArchive(t *testing.T) {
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
		r.snooze(child, "")
		check(r.T, r.AutoArchive())
		if !r.summary(root).Archived || !r.summary(child).Archived {
			r.Fatal("cleared reminder still blocks auto-archive")
		}
	})
}

func TestRestoreStartsNewIdleIntervalWithoutChangingActivity(t *testing.T) {
	run(t, func(r *rig) {
		id, session, _ := r.begin(User)
		done(session, "finished")
		check(r.T, r.Reconfigure(func(cfg *Config, _ map[string]int) error {
			cfg.ArchiveAfterDays = 7
			return nil
		}))
		activity := r.summary(id).Activity
		time.Sleep(10 * 24 * time.Hour)
		check(r.T, r.AutoArchive())
		if !r.summary(id).Archived {
			r.Fatal("expected idle archive")
		}
		check(r.T, failure(r.Archive(id, false, nil, "")))
		check(r.T, r.AutoArchive())
		time.Sleep(7 * 24 * time.Hour)
		check(r.T, r.AutoArchive())
		if got := r.summary(id); got.Archived || got.Activity != activity || !got.ArchivedAt.IsZero() {
			r.Fatal("restored thread lost its idle interval", got)
		}
		time.Sleep(time.Second)
		check(r.T, r.AutoArchive())
		if !r.summary(id).Archived {
			r.Fatal("expired restore kept the thread")
		}
	})
}

func TestStalePinCannotUndoAnotherDevicesChoice(t *testing.T) {
	run(t, func(r *rig) {
		id, session, _ := r.begin(User)
		done(session, "")
		old := r.summary(id).TriageVersion
		r.snooze(id, "forever")
		if _, err := r.Pin(id, true, 1, &old, ""); err != errTriageChanged {
			r.Fatal("stale pin", err)
		}
		r.wantSnooze(id, "forever")
		old = r.summary(id).TriageVersion
		check(r.T, failure(r.Archive(id, true, &old, "")))
		if _, err := r.Pin(id, true, 1, &old, ""); err != errTriageChanged || !r.summary(id).Archived {
			r.Fatal("stale pin restored thread", err)
		}
		old = r.summary(id).TriageVersion
		check(r.T, failure(r.Pin(id, true, 1, &old, "")))
		if _, err := r.Archive(id, true, &old, ""); err != errTriageChanged || r.summary(id).Archived {
			r.Fatal("stale archive hid pin", err)
		}
	})
}

func TestSnoozePinAndRevision(t *testing.T) {
	run(t, func(r *rig) {
		id, s, in := r.begin(User)
		done(s, "")
		r.snooze(id, "forever")
		check(r.T, failure(r.Pin(id, true, 4, nil, "")))
		r.wantSnooze(id, "")
		r.snooze(id, "forever")
		branch, err := r.Fork(id, Fork{Mode: "branch"}, "")
		check(r.T, err)
		r.wantSnooze(id, "forever")
		r.wantSnooze(branch, "")
		seq, err := r.db.ContextSeq(id, in.Markers[0])
		check(r.T, err)
		edit, err := r.Fork(id, Fork{Seq: seq, Mode: "edit"}, "")
		check(r.T, err)
		r.wantSnooze(id, "")
		r.wantSnooze(edit, "")
		if !r.summary(id).Archived || !r.summary(edit).Pinned || r.summary(edit).Order != 4 {
			r.Fatal(r.Index())
		}
	})
}

func TestTriageEditsReturnWhatTakesThemBack(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "finished")
		place := func() Triage {
			t := r.summary(id)
			return Triage{t.Archived, t.Pinned, t.Order, t.SnoozedUntil}
		}
		start := r.summary(id).TriageVersion
		version := start
		for _, edit := range []func() (*TriageItem, error){
			func() (*TriageItem, error) { return r.Snooze(id, "forever", &start, "") },
			func() (*TriageItem, error) { return r.Pin(id, true, 3, nil, "") },
			func() (*TriageItem, error) { return r.Archive(id, true, nil, "") },
		} {
			before := place()
			undo, err := edit()
			check(t, err)
			version++
			if undo == nil || undo.Thread != id || *undo.Expected != version || undo.Triage != before || r.summary(id).TriageVersion != version {
				t.Fatal(undo, before, r.summary(id))
			}
		}
		if undo, err := r.Archive(id, true, nil, ""); undo != nil || err != nil {
			t.Fatal("nothing changed, but it can be undone", undo, err)
		}
		if _, err := r.Snooze(id, "", &start, ""); err != errTriageChanged {
			t.Fatal("a stale visit was accepted", err)
		}
	})
}

func TestRestoreTriage(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "finished")
		other, err := r.Fork(id, Fork{Mode: "branch"}, "")
		check(t, err)
		item := func(id ID, to Triage) TriageItem {
			return TriageItem{Thread: id, Expected: new(r.summary(id).TriageVersion), Triage: to}
		}
		// Archiving and pinning both clear a reminder. It comes back as it
		// was, even if it came due in the meantime.
		for _, due := range []bool{true, false} {
			for _, edit := range []func() (*TriageItem, error){
				func() (*TriageItem, error) { return r.Archive(id, true, nil, "") },
				func() (*TriageItem, error) { return r.Pin(id, true, 2, nil, "") },
			} {
				until := "forever"
				if due {
					until = time.Now().UTC().Add(time.Second).Format(time.RFC3339Nano)
				}
				r.snooze(id, until)
				back, err := edit()
				check(t, err)
				r.wantSnooze(id, "")
				time.Sleep(2 * time.Second)
				restored, err := r.RestoreTriage([]TriageItem{*back}, "")
				check(t, err)
				got := r.summary(id)
				if got.Archived || got.Pinned || got.SnoozedUntil != until || restored[id] != got.TriageVersion || got.TriageVersion != *back.Expected+1 {
					t.Fatal(restored, got)
				}
				if restored, err = r.RestoreTriage([]TriageItem{*back}, ""); err != nil || len(restored) != 0 {
					t.Fatal("restored twice", restored, err)
				}
			}
		}
		// One that changed elsewhere doesn't hold back the rest, and neither
		// does one that can't go back.
		r.snooze(id, "")
		check(t, failure(r.ArchiveMany([]ArchiveItem{{id, new(r.summary(id).TriageVersion)}, {other, new(r.summary(other).TriageVersion)}}, "")))
		stale, fresh := item(id, Triage{}), item(other, Triage{Pinned: true, Order: 4})
		check(t, failure(r.Archive(id, false, nil, "")))
		check(t, failure(r.Archive(id, true, nil, "")))
		missing := TriageItem{Thread: "thr_missing", Expected: new(uint64)}
		restored, err := r.RestoreTriage([]TriageItem{stale, missing, {Thread: id}, item(id, Triage{SnoozedUntil: "invalid"}), fresh, fresh}, "")
		check(t, err)
		if got := r.summary(other); len(restored) != 1 || restored[other] != got.TriageVersion || got.Archived || !got.Pinned || got.Order != 4 {
			t.Fatal(restored, got)
		}
		if !r.summary(id).Archived {
			t.Fatal("an invalid reminder restored half of the thread")
		}
		// Putting a thread away again must not hide work that began since.
		check(t, failure(r.Archive(id, false, nil, "")))
		back := item(id, Triage{Archived: true})
		_, err = r.SendUser(UserSend{Send: Send{To: id, Message: "more"}}, "")
		check(t, err)
		if restored, err := r.RestoreTriage([]TriageItem{back}, ""); err != nil || len(restored) != 0 || r.summary(id).Archived {
			t.Fatal("hid a thread at work", restored, err)
		}
		if _, err := r.RestoreTriage(nil, ""); err == nil {
			t.Fatal("accepted an empty batch")
		}
	})
}

func TestStaleRevisionAndPromotionLeaveTheOriginalAlone(t *testing.T) {
	run(t, func(r *rig) {
		id, s, in := r.begin(User)
		done(s, "finished")
		seq, err := r.db.ContextSeq(id, in.Markers[0])
		check(t, err)
		seen := r.summary(id).TriageVersion
		r.snooze(id, "forever")
		if _, err := r.Fork(id, Fork{Seq: seq, Mode: "edit", Expected: &seen}, ""); err != errTriageChanged {
			t.Fatalf("stale edit: %v", err)
		}
		r.wantSnooze(id, "forever")
		side, err := r.Fork(id, Fork{Mode: "side", Expected: &seen}, "")
		check(t, err)
		version := r.summary(side).TriageVersion
		check(t, failure(r.Archive(side, true, nil, "")))
		if err := r.Promote(side, &version, ""); err != errTriageChanged {
			t.Fatalf("stale promotion: %v", err)
		}
		if t := r.summary(side); !t.Archived || t.SideOf != id {
			r.Fatal(t)
		}
	})
}

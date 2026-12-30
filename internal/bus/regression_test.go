package bus

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestCommitFailureStopsBus(t *testing.T) {
	run(t, func(r *rig) {
		id := r.create(User, "")
		s := <-r.adapter.Opened
		synctest.Wait()
		l := r.live[id]
		_, err := r.db.Exec("CREATE TRIGGER fail BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
		check(r.T, err)
		s.Emit(core.Event{Kind: core.EvReady})
		synctest.Wait()
		if l.ready || r.ctx.Err() == nil || r.state.Threads[id].State != ledger.Starting {
			r.Errorf("failed transition leaked: ready=%v ctx=%v state=%v", l.ready, r.ctx.Err(), r.state.Threads[id].State)
		}
		_, err = r.db.Exec("DROP TRIGGER fail")
		check(r.T, err)
		if err = r.Reset(id, ""); err == nil {
			r.Error("accepted command after fatal error")
		}
		r.quiet(s)
		r.restart()
		reopened := r.ready(id)
		if in := r.input(reopened); in.Text != "hello" {
			r.Fatal(in)
		}
	})
}

func TestUnreadReplyDelaysCompletion(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, sa, task := r.begin(p, "")
		_, sb, _ := r.begin(a, "")
		done(root, "")
		done(sb, "result")
		done(sa, "waiting")
		if r.field(task.Markers[0], "state") != ledger.InContext {
			r.Fatal("returned waiting as the final result")
		}
		in := r.input(sa)
		want := fmt.Sprintf("</lumi-message>\nYou still owe an answer to %s from %s (worker). Your final message will be sent as that answer once nothing is pending, so make it the complete report, not only a response to the messages above.", task.Markers[0], p)
		if !strings.Contains(in.Text, "result") || !strings.HasSuffix(in.Text, want) {
			r.Fatal(in)
		}
		ack(sa, in)
		done(sa, "final")
		time.Sleep(debounce)
		in = r.input(root)
		if !strings.Contains(in.Text, "final") || strings.Contains(in.Text, "waiting") {
			r.Fatal(in)
		}
	})
}

func TestOwedAnswersOnLumiAndUserInput(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User, "")
		a, sa, task := r.begin(p, "")
		b, _, _ := r.begin(a, "")
		q, err := r.Send(b, Send{To: a, Message: "question", NeedsReply: true, Urgent: true}, "")
		check(r.T, err)
		in := r.input(sa)
		if !strings.HasSuffix(in.Text, replyHint) || strings.Contains(in.Text, "You still owe") {
			r.Fatal(in.Text)
		}
		ack(sa, in)
		r.send(User, a, "user input")
		r.apply(func(c *change) { c.note(a, "notice", "") })
		done(sa, "waiting")
		in = r.input(sa)
		if in.Origin != core.OriginUser || in.Text != "user input" {
			r.Fatal(in)
		}
		ack(sa, in)
		done(sa, "waiting")
		in = r.input(sa)
		want := fmt.Sprintf("</lumi-message>\nYou still owe an answer to %s from %s (worker); %s from %s (worker).", task.Markers[0], p, q, b)
		if in.Origin != core.OriginLumi || !strings.Contains(in.Text, want) || strings.Contains(in.Text, replyHint) {
			r.Fatal(in)
		}
	})
}

type failedSubmit struct {
	*fake.Session
	fail <-chan error
}

func (s failedSubmit) Submit(ctx context.Context, in core.Input) error {
	if err := s.Session.Submit(ctx, in); err != nil {
		return err
	}
	select {
	case err := <-s.fail:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (r *rig) submitResults() chan<- error {
	results := make(chan error)
	open := r.cfg.Open
	r.cfg.Open = func(ctx context.Context, t Thread) (core.Session, func(), error) {
		s, cleanup, err := open(ctx, t)
		if err != nil {
			return nil, cleanup, err
		}
		return failedSubmit{s.(*fake.Session), results}, cleanup, nil
	}
	return results
}

func TestSubmitFailureUnloadsRequests(t *testing.T) {
	run(t, func(r *rig) {
		fail := r.submitResults()
		id := r.create(User, "")
		s := r.ready(id)
		r.input(s)
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "approve", Kind: core.RequestPermission}})
		s.Emit(core.Event{Kind: core.EvState, State: core.StateBlocked})
		synctest.Wait()
		fail <- errors.New("submit failed")
		synctest.Wait()
		th := r.state.Threads[id]
		if th.Loaded || len(th.Requests) != 0 || th.Blocked || r.live[id] != nil || len(r.Index().Inbox) != 1 {
			r.Fatal(r.Index())
		}
		r.send(User, id, "retry")
		r.ready(id)
	})
}

func TestRejectedSubmission(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		done(root, "")
		results := r.submitResults()
		id := r.create(p, "")
		s := r.ready(id)
		time.Sleep(debounce)
		task := r.input(s).Markers[0]
		r.send(User, id, "next")
		rejected := fmt.Errorf("%w: bad input", core.ErrRejected)
		results <- rejected
		next := r.input(s)
		if next.Text != "next" || next.Steer || r.field(task, "outcome") != "failed" || r.field(task, "data->>'error'") != rejected.Error() {
			r.Fatal(next, r.field(task, "data"))
		}
		results <- nil
		ack(s, next)
		time.Sleep(debounce)
		if note := r.input(root); !strings.Contains(note.Text, "bad input") || !strings.Contains(note.Text, string(task)) {
			r.Fatal(note)
		}
		mid, err := r.Send(User, Send{To: id, Message: "bad steer", Urgent: true}, "")
		check(r.T, err)
		if !r.input(s).Steer {
			r.Fatal("expected steer")
		}
		results <- rejected
		r.quiet(s)
		if r.field(mid, "outcome") != "failed" || r.state.Threads[id].State != ledger.Running || r.field(next.Markers[0], "state") != ledger.InContext {
			r.Fatal("rejected steer disturbed the active turn")
		}
		done(s, "done")
	})
}

func TestRecoveryDuringAutonomousTurn(t *testing.T) {
	for _, when := range []string{"before-ready", "during-check"} {
		t.Run(when, func(t *testing.T) {
			run(t, func(r *rig) {
				id := r.create(User, "")
				s := r.ready(id)
				m := r.input(s).Markers[0]
				release := make(chan struct{})
				r.adapter.Has = func(core.MessageID) (bool, error) { <-release; return true, nil }
				r.restart()
				s = <-r.adapter.Opened
				ready := core.Event{Kind: core.EvReady}
				if when == "during-check" {
					s.Emit(ready)
					synctest.Wait()
				}
				s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
				if when == "before-ready" {
					s.Emit(ready)
				}
				synctest.Wait()
				close(release)
				synctest.Wait()
				if state := r.field(m, "state"); state != ledger.InContext || r.state.Threads[id].State != ledger.Running {
					r.Fatalf("message=%s thread=%s", state, r.state.Threads[id].State)
				}
				time.Sleep(debounce)
				r.quiet(s)
				done(s, "autonomous")
				if !strings.Contains(r.input(s).Text, "Lumi restarted") {
					r.Fatal("missing restart note")
				}
			})
		})
	}
}

func TestWakeChargedOnConfirmation(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Budget = 1
		p, root, _ := r.begin(User, "")
		done(root, "")
		a := r.create(p, "")
		child := r.ready(a)
		time.Sleep(debounce)
		in := r.input(child)
		if r.state.Threads[p].Wakes != 0 {
			r.Error("charged before acceptance")
		}
		r.restart()
		resumed := r.ready(a)
		time.Sleep(debounce)
		retry := r.input(resumed)
		if !slices.Contains(retry.Markers, in.Markers[0]) || r.state.Threads[p].Wakes != 0 {
			r.Fatal("retry blocked or charged")
		}
		ack(resumed, retry)
		resumed.Emit(core.Event{Kind: core.EvInput, Origin: retry.Origin, Markers: retry.Markers})
		synctest.Wait()
		if r.state.Threads[p].Wakes != 1 {
			r.Fatal("expected one wake for one batch")
		}
	})
}

func TestSiblingNoteReusedOnRetry(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		_, sa, _ := r.begin(p, "")
		r.begin(p, "")
		done(root, "")
		done(sa, "result")
		time.Sleep(debounce)
		in := r.input(root)
		root.Emit(core.Event{Kind: core.EvExited, Error: "disconnected"})
		synctest.Wait()
		r.send(User, p, "retry")
		root = r.ready(p)
		ack(root, r.input(root))
		done(root, "")
		retry := r.input(root)
		if !slices.Equal(in.Markers, retry.Markers) || strings.Count(retry.Text, "Threads you started that are still working:") != 1 {
			r.Fatal(retry)
		}
	})
}

func TestIdleCycleBehindBusyPath(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		time.Sleep(time.Millisecond) // DFS used to visit the root first, then the busy child.
		b, sb, _ := r.begin(p, "")
		c, sc, _ := r.begin(p, "")
		sb.Emit(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: string(c)})
		synctest.Wait()
		_, err := r.Send(b, Send{To: c, Message: "busy path", NeedsReply: true}, "")
		check(r.T, err)
		owed, err := r.Send(c, Send{To: p, Message: "idle cycle", NeedsReply: true}, "")
		check(r.T, err)
		done(root, "")
		ack(root, r.input(root))
		done(sc, "")
		ack(sc, r.input(sc))
		done(sc, "")
		done(root, "")
		time.Sleep(debounce)
		if in := r.input(root); !strings.Contains(in.Text, "reply_to="+string(owed)) {
			r.Fatal(in)
		}
		r.quiet(sc)
		r.quiet(sb)
	})
}

func TestWakeAllWaitsForParentTurn(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, _, task := r.begin(p, "all")
		_, err := r.Send(a, Send{To: p, ReplyTo: task.Markers[0], Message: "first", Urgent: true}, "")
		check(r.T, err)
		r.quiet(root)
		_, sb, _ := r.begin(p, "all")
		done(root, "")
		time.Sleep(debounce)
		r.quiet(root)
		done(sb, "second")
		r.quiet(root)
		time.Sleep(debounce)
		in := r.input(root)
		if !strings.Contains(in.Text, "first") || !strings.Contains(in.Text, "second") || in.Steer {
			r.Fatal(in)
		}
	})
}

func TestWakeAllDuringLaterTurn(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, _, task := r.begin(p, "all")
		_, sb, _ := r.begin(p, "all")
		done(root, "")
		r.send(User, p, "turn two")
		ack(root, r.input(root))
		_, err := r.Send(a, Send{To: p, ReplyTo: task.Markers[0], Message: "first", Urgent: true}, "")
		check(r.T, err)
		done(sb, "second")
		time.Sleep(maxDelay)
		r.quiet(root)
		done(root, "")
		in := r.input(root)
		if in.Steer || len(in.Markers) != 2 || !strings.Contains(in.Text, "first") || !strings.Contains(in.Text, "second") {
			r.Fatal(in)
		}
	})
}

func TestOneNudgePerComponent(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, sa, _ := r.begin(p, "")
		b, sb, _ := r.begin(p, "")
		for _, child := range []ID{a, b} {
			_, err := r.Send(child, Send{To: p, Message: "question", NeedsReply: true}, "")
			check(r.T, err)
		}
		done(root, "")
		ack(root, r.input(root))
		done(sa, "")
		done(sb, "")
		done(root, "")
		time.Sleep(debounce)
		n := r.input(root)
		if n.Origin != core.OriginLumi || len(n.Markers) != 1 {
			r.Fatal(n)
		}
		ack(root, n)
		done(root, "still waiting")
		time.Sleep(debounce)
		r.quiet(root)
		if len(r.Index().Inbox) != 1 {
			r.Fatal(r.Index())
		}
	})
}

func TestThreadInputLimits(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User, "")
		a, err := r.Create(p, Spawn{Task: "task", Name: strings.Repeat("字", 101)}, "")
		check(r.T, err)
		if r.List(p)[0].Name != strings.Repeat("字", 100) {
			r.Error("thread name not limited to 100 characters")
		}
		_, err = r.Send(p, Send{To: a, Message: strings.Repeat("x", 256<<10+1)}, "")
		if err == nil || !strings.Contains(err.Error(), "256 KiB") {
			r.Error("missing size error", err)
		}
	})
}

func TestDropLateDelta(t *testing.T) {
	run(t, func(r *rig) {
		id, _, _ := r.begin(User, "")
		l := r.live[id]
		r.cfg.Delta = func(ID, core.Event) { r.Error("late delta published") }
		check(r.T, r.Stop(User, id, "", ""))
		r.event(id, l, core.Event{Kind: core.EvTextDelta, Text: "late"})
	})
}

func TestNativeRetryClearsFailure(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "bad"})
		s.Emit(core.Event{Kind: core.EvInput, Origin: core.OriginUser, Text: "retry"})
		synctest.Wait()
		if r.state.Threads[id].State == ledger.Failed || len(r.Index().Inbox) != 0 {
			r.Error(r.Index())
		}
		s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginUser})
		done(s, "ok")
		if len(r.Index().Inbox) != 0 || r.state.Threads[id].Problem != "" {
			r.Fatal(r.Index())
		}
	})
}

func TestExitReopensForBlockedInput(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		done(s, "")
		s.Emit(core.Event{Kind: core.EvState, State: core.StateBlocked})
		synctest.Wait()
		r.send(User, id, "pending")
		r.adapter.Has = func(core.MessageID) (bool, error) { r.Error("attempted delivery on exited session"); return false, nil }
		s.Emit(core.Event{Kind: core.EvExited})
		next := r.ready(id)
		if in := r.input(next); in.Text != "pending" {
			r.Fatal(in)
		}
	})
}

func TestNoInterruptBetweenTurns(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		r.send(User, id, "next")
		done(s, "")
		in := r.input(s)
		if err := r.Interrupt(r.Context(), id, 1); err == nil || err.Error() != "turn already ended" {
			r.Fatal(err)
		}
		ack(s, in)
		check(r.T, r.Interrupt(r.Context(), id, 2))
	})
}

func TestPausedUnreadAllowsCompletion(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Budget = 1
		p, _, _ := r.begin(User, "")
		a, s, task := r.begin(p, "")
		r.send(p, a, "budget blocked")
		done(s, "final")
		r.quiet(s)
		if r.field(task.Markers[0], "outcome") != "replied" {
			r.Fatal("blocked message prevented completion")
		}
	})
}

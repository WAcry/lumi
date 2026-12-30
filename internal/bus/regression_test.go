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

func TestChildUpdates(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Budget = 3 // task, reply and one update
		a, parent, _ := r.begin(User, "")
		b, child, task := r.begin(a, "all")
		done(parent, "")
		receive := func(kind, text string) core.MessageID {
			r.Helper()
			in := r.input(parent)
			if in.Steer || len(in.Markers) != 1 || !strings.Contains(in.Text, fmt.Sprintf(`kind="%s" reply-to="%s"`, kind, task.Markers[0])) {
				r.Fatal(in)
			}
			ack(parent, in)
			want := core.Delivered{ID: in.Markers[0], From: b, Kind: kind, ReplyTo: task.Markers[0], Text: text}
			if got := r.delivered(a, want.ID); !slices.Equal(got, []core.Delivered{want}) {
				r.Fatal(got)
			}
			return want.ID
		}
		done(child, "waiting for my subagent")
		time.Sleep(debounce)
		receive("reply", "waiting for my subagent")
		child.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
		done(child, "final summary")
		time.Sleep(debounce)
		r.quiet(parent)
		done(parent, "")
		id := receive("update", "final summary")
		if r.field(id, "wake_group") != "" || r.state.Threads[a].Wakes != 3 {
			r.Fatal("update inherited a wake group or missed the budget")
		}
		page, err := r.db.Search(r.Context(), "summary", a, 0, 10)
		check(r.T, err)
		if len(page.Hits) != 1 || page.Hits[0].Message != id || page.Hits[0].Sender != b || page.Hits[0].Role != "agent" {
			r.Fatal(page)
		}
		done(parent, "")
		child.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
		done(child, "over budget")
		time.Sleep(debounce)
		r.quiet(parent)
		if !r.state.Threads[a].Paused {
			r.Fatal("update bypassed the wake budget")
		}
	})
}

func TestUserTurnUpdatesParentAfterRestart(t *testing.T) {
	run(t, func(r *rig) {
		a, parent, _ := r.begin(User, "")
		b, child, task := r.begin(a, "")
		_, err := r.Send(b, Send{To: a, Message: "first", ReplyTo: task.Markers[0]}, "")
		check(r.T, err)
		done(child, "already replied")
		done(parent, "")
		first := r.input(parent)
		if len(first.Markers) != 1 || strings.Contains(first.Text, "already replied") {
			r.Fatal(first)
		}
		ack(parent, first)
		done(parent, "")
		r.restart()

		r.send(User, b, "please elaborate")
		child = r.ready(b)
		ack(child, r.input(child))
		done(child, "more detail")
		parent = r.ready(a)
		time.Sleep(debounce)
		in := r.input(parent)
		ack(parent, in)
		want := core.Delivered{ID: in.Markers[0], From: b, Kind: "update", ReplyTo: task.Markers[0], Text: "more detail"}
		if got := r.delivered(a, want.ID); !slices.Equal(got, []core.Delivered{want}) {
			r.Fatal(got)
		}
		done(parent, "")
		question, err := r.Send(a, Send{To: b, Message: "one last question", NeedsReply: true}, "")
		check(r.T, err)
		time.Sleep(debounce)
		ack(child, r.input(child))
		done(child, "answer")
		time.Sleep(debounce)
		answer := r.input(parent)
		if len(answer.Markers) != 1 || r.field(answer.Markers[0], "reply_to") != string(question) {
			r.Fatal(answer)
		}
	})
}

func TestNoChildUpdate(t *testing.T) {
	child := Thread{ID: "child", Parent: "parent", AnsweredTask: "task"}
	for _, tc := range []struct {
		parent, pending string
		outcome         core.Outcome
		text            string
	}{
		{ledger.Stopped, "", core.OutcomeDone, "late"},
		{ledger.Idle, "", core.OutcomeDone, ""},
		{ledger.Idle, "", core.OutcomeFailed, "failed"},
		{ledger.Idle, "", core.OutcomeInterrupted, "interrupted"},
		{ledger.Idle, ledger.Stored, core.OutcomeDone, "waiting"},
		{ledger.Idle, ledger.Delivering, core.OutcomeDone, "waiting"},
		{ledger.Idle, ledger.InContext, core.OutcomeDone, "waiting"},
	} {
		c := change{State: ledger.State{Threads: map[ID]Thread{"parent": {State: tc.parent}}}}
		if tc.pending != "" {
			c.Pending = []Message{{From: "parent", To: "child", State: tc.pending, NeedsReply: true}}
		}
		c.complete(child, core.Event{Outcome: tc.outcome, Text: tc.text}, &progress{flush: true})
		if slices.ContainsFunc(c.Pending, func(m Message) bool { return m.To == "parent" }) {
			t.Fatal(tc, c.Pending)
		}
	}
}

func TestBlankTurnRetriesOwedReplies(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, child, task := r.begin(p, "")
		q, err := r.Send(p, Send{To: a, Message: "question", NeedsReply: true, Urgent: true}, "")
		check(r.T, err)
		ack(child, r.input(child))
		done(root, "")
		wakes := r.wakes(p)
		done(child, " \n\t")
		time.Sleep(debounce)
		r.quiet(root)
		if th := r.state.Threads[a]; th.AnsweredTask != "" || th.Problem != "" ||
			r.field(task.Markers[0], "state") != ledger.InContext || r.field(q, "state") != ledger.InContext {
			r.Fatal(th, r.state.Pending)
		}
		in := r.input(child)
		if in.Origin != core.OriginLumi || len(in.Markers) != 1 {
			r.Fatal(in)
		}
		ack(child, in)
		text := fmt.Sprintf("Your last turn ended without a final message, so nothing was sent to %s from %s (worker); %s from %s (worker). End your next turn with a complete final message; it will be sent as your answer.", task.Markers[0], p, q, p)
		want := core.Delivered{ID: in.Markers[0], From: lumi, Kind: "note", Text: text}
		if got := r.delivered(a, want.ID); !slices.Equal(got, []core.Delivered{want}) || r.wakes(p) != wakes+1 {
			r.Fatal(got, r.wakes(p))
		}
		done(child, "answer")
		time.Sleep(debounce)
		in = r.input(root)
		if len(in.Markers) != 2 || r.state.Threads[a].AnsweredTask != task.Markers[0] {
			r.Fatal(in, r.state.Threads[a])
		}
		for i, id := range []core.MessageID{task.Markers[0], q} {
			if r.field(id, "outcome") != "replied" || r.field(in.Markers[i], "reply_to") != string(id) || r.field(in.Markers[i], "body") != "answer" {
				r.Fatal(id, in)
			}
		}
	})
}

func TestRepeatedBlankTurnNeedsUser(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		a, child, task := r.begin(p, "")
		done(root, "")
		done(child, "")
		r.restart() // The note and its per-request guard must survive together.
		child = r.ready(a)
		time.Sleep(debounce)
		ack(child, r.input(child))
		done(child, "")
		time.Sleep(maxDelay)
		r.quiet(child)
		if th := r.state.Threads[a]; th.State != ledger.Idle || th.AnsweredTask != "" || th.Problem != "没有产生答复" ||
			r.field(task.Markers[0], "state") != ledger.InContext || !slices.Equal(r.Index().Inbox, []Attention{{Thread: a, Title: th.Problem}}) {
			r.Fatal(r.Index(), r.state.Pending)
		}
		r.send(User, a, "continue")
		ack(child, r.input(child))
		if r.state.Threads[a].Problem == "" {
			r.Fatal("problem cleared before reply")
		}
		done(child, "answer")
		if len(r.Index().Inbox) != 0 || r.field(task.Markers[0], "outcome") != "replied" {
			r.Fatal(r.Index())
		}
	})
}

func TestBlankTurnHoldsWakeAll(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		_, first, _ := r.begin(p, "all")
		_, second, _ := r.begin(p, "all")
		done(root, "")
		done(first, "one")
		done(second, "")
		time.Sleep(maxDelay)
		r.quiet(root)
		ack(second, r.input(second))
		done(second, "two")
		time.Sleep(debounce)
		if in := r.input(root); len(in.Markers) != 2 || !strings.Contains(in.Text, "one") || !strings.Contains(in.Text, "two") {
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
		s.Emit(core.Event{Kind: core.EvState, State: core.StateBusy})
		synctest.Wait()
		fail <- errors.New("submit failed")
		synctest.Wait()
		th := r.state.Threads[id]
		if th.Loaded || len(th.Requests) != 0 || r.live[id] != nil || len(r.Index().Inbox) != 1 {
			r.Fatal(r.Index())
		}
		r.send(User, id, "retry")
		r.ready(id)
	})
}

func TestBusySteerQueuesCommand(t *testing.T) {
	run(t, func(r *rig) {
		results := r.submitResults()
		id, s, _ := r.begin(User, "")
		results <- nil
		marker, err := r.SendUser(UserSend{Send: Send{To: id, Urgent: true}, Parts: []core.Part{{Kind: core.PartCommand, Name: "review"}}}, "")
		check(r.T, err)
		if in := r.input(s); !in.Steer || in.Text != "/review" {
			r.Fatal(in)
		}
		results <- core.ErrBusy
		r.quiet(s)
		if r.field(marker, "state") != ledger.Stored {
			r.Fatal("busy command was not queued")
		}
		done(s, "")
		in := r.input(s)
		if in.Steer || in.Text != "/review" || in.Markers[0] != marker || in.Parts[0].Kind != core.PartCommand {
			r.Fatal(in)
		}
		results <- nil
		ack(s, in)
		done(s, "")
		r.quiet(s)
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
		if slices.ContainsFunc(r.state.Pending, func(m Message) bool { return m.Kind == "update" }) {
			r.Fatal("a rejected task received an update")
		}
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

func TestRecoveredUpdatesChargeOneWake(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		_, child, _ := r.begin(p, "")
		done(child, "answer")
		done(root, "")
		ack(root, r.input(root))
		for _, text := range []string{"first", "second"} {
			child.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
			done(child, text)
		}
		done(root, "")
		batch := r.input(root)
		if len(batch.Markers) != 2 {
			r.Fatal(batch)
		}
		before := r.wakes(p)
		r.adapter.Has = func(id core.MessageID) (bool, error) { return slices.Contains(batch.Markers, id), nil }
		r.restart()
		r.ready(p)
		for _, id := range batch.Markers {
			if got := r.delivered(p, id); len(got) != 1 || got[0].Kind != "update" {
				r.Fatal(got)
			}
		}
		if got := r.wakes(p); got != before+1 {
			r.Fatalf("wakes after recovery = %d, want %d", got, before+1)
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
		_, grantErr := r.Send(User, Send{To: b, Message: string(c), Urgent: true}, "")
		check(r.T, grantErr)
		ack(sb, r.input(sb))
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

type failedClose struct{ core.Session }

func (s failedClose) Close(ctx context.Context) error {
	s.Session.Close(ctx)
	return errors.New("unconfirmed interrupt")
}

func TestStopRecordsCloseError(t *testing.T) {
	run(t, func(r *rig) {
		open := r.cfg.Open
		r.cfg.Open = func(ctx context.Context, t Thread) (core.Session, func(), error) {
			s, cleanup, err := open(ctx, t)
			return failedClose{s}, cleanup, err
		}
		id, _, _ := r.begin(User, "")
		check(r.T, r.Stop(User, id, "", ""))
		synctest.Wait()
		rows, err := r.db.After("thread/"+string(id), 0, 100)
		check(r.T, err)
		if last := string(rows[len(rows)-1].Data); !strings.Contains(last, "unconfirmed interrupt") || r.state.Threads[id].State != ledger.Stopped {
			r.Fatal(last)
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

func TestRetryClearsFailure(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "bad"})
		synctest.Wait()
		r.send(User, id, "retry")
		ack(s, r.input(s))
		synctest.Wait()
		if r.state.Threads[id].State == ledger.Failed || len(r.Index().Inbox) != 0 {
			r.Error(r.Index())
		}
		done(s, "ok")
		if len(r.Index().Inbox) != 0 || r.state.Threads[id].Problem != "" {
			r.Fatal(r.Index())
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

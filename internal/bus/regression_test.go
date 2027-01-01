package bus

import (
	"context"
	"encoding/json"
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
		id := r.create(User)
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

func TestPrivateTurnsNeverReportOrRemind(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		id, child, task := r.begin(p)
		done(parent, "")
		done(child, "still working")
		for _, text := range []string{"", "autonomous final", ""} {
			child.Emit(core.Event{Kind: core.EvTurnStarted, Origin: core.OriginSelf})
			done(child, text)
			time.Sleep(maxDelay)
			r.quiet(parent)
			r.quiet(child)
		}
		if len(r.Index().Inbox) != 0 || r.field(task.Markers[0], "state") != ledger.InContext ||
			!strings.Contains(r.List(p)[0].Status, "owes a reply to "+string(p)) {
			r.Fatal(r.Index())
		}
		r.restart()
		r.send(User, id, "private question")
		child = r.ready(id)
		in := r.input(child)
		if in.Text != "private question" {
			r.Fatal(in)
		}
		ack(child, in)
		r.reply(id, p, task, "report")
		parent = r.ready(p)
		time.Sleep(debounce)
		report := r.input(parent)
		if len(report.Markers) != 1 || !strings.Contains(report.Text, "report") {
			r.Fatal(report)
		}
		ack(parent, report)
		done(parent, "thanks")
		done(child, "final")
		for range 20 {
			r.send(User, id, "direct")
			ack(child, r.input(child))
			done(child, "user only")
		}
		time.Sleep(maxDelay)
		r.quiet(parent)
		r.quiet(child)
		if len(r.state.Pending) != 0 {
			r.Fatal(r.state.Pending)
		}
	})
}

func TestFailureNotifiesRequesterWithoutSettling(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		a, child, task := r.begin(p)
		done(parent, "")
		child.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "broken"})
		time.Sleep(debounce)
		note := r.input(parent)
		if !strings.Contains(note.Text, "broken") || note.Origin != core.OriginLumi || r.field(task.Markers[0], "state") != ledger.InContext {
			r.Fatal(note)
		}
		ack(parent, note)
		done(parent, "")
		r.send(User, a, "resume")
		ack(child, r.input(child))
		r.reply(a, p, task, "recovered")
		time.Sleep(debounce)
		if !strings.Contains(r.input(parent).Text, "recovered") {
			r.Fatal("result missing after retry")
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
		id := r.create(User)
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

func TestRetryInputChecksOriginalReceipt(t *testing.T) {
	for _, received := range []bool{false, true} {
		t.Run(fmt.Sprintf("received=%v", received), func(t *testing.T) {
			run(t, func(r *rig) {
				result := r.submitResults()
				id := r.create(User)
				s := r.ready(id)
				first := r.input(s)
				marker := first.Markers[0]
				var checked []core.MessageID
				r.adapter.Has = func(m core.MessageID) (bool, error) {
					checked = append(checked, m)
					return received, nil
				}
				result <- errors.New("lost connection before receipt")
				synctest.Wait()
				version := r.summary(id).TriageVersion
				stale := version + 1
				if r.RetryInput(id, marker, &stale, "") == nil || r.RetryInput(id, "other", &version, "") == nil {
					r.Fatal("accepted a stale retry")
				}
				check(r.T, r.RetryInput(id, marker, &version, ""))
				if r.RetryInput(id, marker, &version, "") == nil {
					r.Fatal("accepted a second retry during recovery")
				}
				s = r.ready(id)
				if !slices.Equal(checked, first.Markers) {
					r.Fatal("did not check the original receipt", checked)
				}
				if !received {
					in := r.input(s)
					if !slices.Equal(in.Markers, first.Markers) || first.Text != in.Text {
						r.Fatal("changed or duplicated input", in)
					}
					result <- nil
					ack(s, in)
					done(s, "")
				}
				r.quiet(s)
				if r.summary(id).State != ledger.Idle || r.summary(id).Queue != nil {
					r.Fatal(r.summary(id))
				}
				history, err := r.Read(Read{Thread: id})
				check(r.T, err)
				if strings.Count(history, first.Text) != 1 {
					r.Fatal(history)
				}
			})
		})
	}
}

func TestSteerQueuedUserMessage(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		turn := r.summary(id).Turn
		a, err := r.SendUser(UserSend{Send: Send{To: id, Message: "first"}}, "")
		check(t, err)
		b, err := r.SendUser(UserSend{Send: Send{To: id, Message: "second"}}, "")
		check(t, err)
		peer, _, _ := r.begin(User)
		other, err := r.Send(peer, Send{To: id, Message: "other"}, "")
		check(t, err)
		if r.SteerQueued(id, a, turn+1, "") == nil || r.SteerQueued(id, other, turn, "") == nil {
			t.Fatal("accepted an unrelated message or turn")
		}
		r.quiet(s)
		if q := r.summary(id).Queue; q == nil || q.ID != a || q.Text != "first" || q.Count != 2 || q.Steering {
			t.Fatal(q)
		}
		check(t, r.SteerQueued(id, a, turn, ""))
		in := r.input(s)
		if !in.Steer || in.Text != "first" || !slices.Equal(in.Markers, []core.MessageID{a}) {
			t.Fatal(in)
		}
		if r.SteerQueued(id, a, turn, "") == nil {
			t.Fatal("already delivering")
		}
		ack(s, in)
		r.quiet(s)
		if q := r.summary(id).Queue; q == nil || q.ID != b || q.Count != 1 {
			t.Fatal(q)
		}
		done(s, "done")
		in = r.input(s)
		if in.Steer || in.Text != "second" || r.summary(id).Queue != nil {
			t.Fatal(in)
		}
	})
}

func TestSteerTargetsTheTurnAtSendTime(t *testing.T) {
	for _, mode := range []string{"queued", "queued-agent", "delayed-client"} {
		t.Run(mode, func(t *testing.T) {
			run(t, func(r *rig) {
				id, s, _ := r.begin(User)
				observed := r.summary(id).Turn
				post := func() core.MessageID {
					m, err := r.SendUser(UserSend{Send: Send{To: id, Message: "second", Steer: true}, Turn: observed}, "")
					check(r.T, err)
					return m
				}
				var second core.MessageID
				var first core.Input
				if mode != "delayed-client" {
					post()
					first = r.input(s)
					if !first.Steer {
						r.Fatal(first)
					}
					if mode == "queued-agent" {
						agent, _, _ := r.begin(User)
						var err error
						second, err = r.Send(agent, Send{To: id, Message: "second", Steer: true}, "")
						check(r.T, err)
					} else {
						second = post()
					}
					r.quiet(s)
				}
				s.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "b", Origin: core.OriginSelf})
				synctest.Wait()
				if mode == "delayed-client" {
					second = post()
				} else {
					ack(s, first)
				}
				r.quiet(s)
				done(s, "b done")
				next := r.input(s)
				if next.Steer || next.ExpectedTurn != "" || !slices.Equal(next.Markers, []core.MessageID{second}) {
					r.Fatalf("stale steer was not queued: %+v", next)
				}
				ack(s, next)
				done(s, "delivered")
				r.quiet(s)
			})
		})
	}
}

func TestSteerAcrossTurnBoundary(t *testing.T) {
	for _, mode := range []string{"busy", "missing", "delivered"} {
		t.Run(mode, func(t *testing.T) {
			run(t, func(r *rig) {
				results := r.submitResults()
				id, err := r.CreateUser(UserSpawn{Spawn: Spawn{Task: "first"}, Permission: core.PermissionFull}, "")
				check(r.T, err)
				s := r.ready(id)
				first := r.input(s)
				results <- nil
				s.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "a", Origin: core.OriginUser, Settings: &first.Settings})
				s.Emit(core.Event{Kind: core.EvInput, TurnID: "a", Origin: core.OriginUser, Markers: first.Markers})
				synctest.Wait()
				modeAsk := core.PermissionAsk
				check(r.T, r.Configure(id, SettingsPatch{Permission: &modeAsk}, ""))
				marker, err := r.SendUser(UserSend{Send: Send{To: id, Message: "continue", Steer: true}, Turn: r.summary(id).Turn}, "")
				check(r.T, err)
				in := r.input(s)
				if !in.Steer || in.ExpectedTurn != "a" || in.Settings.Permission != core.PermissionAsk {
					r.Fatal(in)
				}
				checked := make(chan core.MessageID, 1)
				r.adapter.Has = func(id core.MessageID) (bool, error) {
					checked <- id
					return mode == "delivered", nil
				}
				s.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "b", Origin: core.OriginSelf})
				synctest.Wait()
				if mode == "busy" {
					results <- core.ErrBusy
				} else {
					results <- core.ErrUnconfirmed
				}
				r.quiet(s)
				th, live, err := r.Lookup(id)
				check(r.T, err)
				if th.State != ledger.Running || live == nil || !th.Loaded || len(checked) != 0 {
					r.Fatalf("lost the new turn: %+v", th)
				}
				done(s, "second")
				if mode != "busy" && (len(checked) != 1 || <-checked != marker) {
					r.Fatal("stale input was not reconciled")
				}
				if mode == "delivered" {
					r.quiet(s)
					if r.field(marker, "state") != ledger.Settled {
						r.Fatal("recovered receipt was not settled")
					}
					seq, err := r.db.ContextSeq(id, marker)
					if err != nil || seq == 0 {
						r.Fatal("recovered input lost its position", seq, err)
					}
					return
				}
				next := r.input(s)
				if next.Steer || next.ExpectedTurn != "" || next.Settings.Permission != core.PermissionAsk || !slices.Equal(next.Markers, in.Markers) {
					r.Fatalf("wrong delivery after turn change: %+v", next)
				}
				results <- nil
				ack(s, next)
				done(s, "confirmed")
				r.quiet(s)
			})
		})
	}
}

func TestBusySteerQueuesSkill(t *testing.T) {
	run(t, func(r *rig) {
		results := r.submitResults()
		var updates []*PendingInput
		r.cfg.Pending = func(_ ID, p *PendingInput) { updates = append(updates, p) }
		id, s, _ := r.begin(User)
		results <- nil
		r.quiet(s)
		updates = nil
		marker, err := r.SendUser(UserSend{Send: Send{To: id, Steer: true}, Turn: r.summary(id).Turn, Parts: []core.Part{{Kind: core.PartSkill, Name: "audit"}}}, "")
		check(r.T, err)
		if in := r.input(s); !in.Steer || in.Text != "$audit" {
			r.Fatal(in)
		}
		if len(updates) != 1 || updates[0] == nil || updates[0].ID != marker || !updates[0].Steer || r.summary(id).Queue != nil {
			r.Fatal("missing steer preview", updates)
		}
		history, err := r.Read(Read{Thread: id})
		check(r.T, err)
		if strings.Contains(history, "$audit") {
			r.Fatal("unconfirmed input reached thread_read", history)
		}
		results <- core.ErrBusy
		r.quiet(s)
		if q := r.summary(id).Queue; q == nil || q.ID != marker || q.Steering || len(updates) != 2 || updates[1] != nil {
			r.Fatal("busy steer should return to the queue", q, updates)
		}
		if r.field(marker, "state") != ledger.Stored {
			r.Fatal("busy skill invocation was not queued")
		}
		done(s, "")
		in := r.input(s)
		if len(updates) != 3 || updates[2] == nil || updates[2].ID != marker || updates[2].Steer || !updates[2].SentAt.Equal(updates[0].SentAt) {
			r.Fatal("expected original message without steer after turn boundary", updates)
		}
		if in.Steer || in.Text != "$audit" || in.Markers[0] != marker || in.Parts[0].Kind != core.PartSkill {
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
		p, root, _ := r.begin(User)
		done(root, "")
		results := r.submitResults()
		id := r.create(p)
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
		sent := time.Now()
		mid, err := r.SendUser(UserSend{Send: Send{To: id, Message: "bad steer", Steer: true}, Turn: r.summary(id).Turn}, "")
		check(r.T, err)
		if !r.input(s).Steer {
			r.Fatal("expected steer")
		}
		time.Sleep(time.Second)
		results <- rejected
		r.quiet(s)
		if r.field(mid, "outcome") != "failed" || r.state.Threads[id].State != ledger.Running || r.field(next.Markers[0], "state") != ledger.InContext {
			r.Fatal("rejected steer disturbed the active turn")
		}
		var raw []byte
		check(r.T, r.db.QueryRow("SELECT data FROM events WHERE topic=? AND data->>'kind'='notice' ORDER BY seq DESC LIMIT 1", "thread/"+string(id)).Scan(&raw))
		var notice core.Event
		check(r.T, json.Unmarshal(raw, &notice))
		if !notice.Steer || !notice.SentAt.Equal(sent) || !notice.At.After(sent) {
			r.Fatal("lost rejected message metadata", notice)
		}
		done(s, "done")
		if slices.ContainsFunc(r.state.Pending, func(m Message) bool { return m.Kind == "update" }) {
			r.Fatal("a rejected task received an update")
		}
	})
}

func TestRecoveryDuringAutonomousTurn(t *testing.T) {
	for _, when := range []string{"before-ready", "during-check", "check-failed"} {
		t.Run(when, func(t *testing.T) {
			run(t, func(r *rig) {
				id := r.create(User)
				s := r.ready(id)
				m := r.input(s).Markers[0]
				release := make(chan struct{})
				checks := 0
				r.adapter.Has = func(core.MessageID) (bool, error) {
					<-release
					checks++
					if when == "check-failed" && checks == 1 {
						return false, errors.New("transcript not ready")
					}
					return true, nil
				}
				r.restart()
				s = <-r.adapter.Opened
				ready := core.Event{Kind: core.EvReady}
				if when != "before-ready" {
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
				want := ledger.InContext
				if when == "check-failed" {
					want = ledger.Delivering
				}
				if state := r.field(m, "state"); state != want || r.state.Threads[id].State != ledger.Running || checks != 1 {
					r.Fatalf("message=%s thread=%s", state, r.state.Threads[id].State)
				}
				time.Sleep(debounce)
				r.quiet(s)
				done(s, "autonomous")
				if when == "check-failed" && (checks != 2 || r.field(m, "state") != ledger.Settled) {
					r.Fatal("receipt not checked on completion")
				}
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
		p, root, _ := r.begin(User)
		done(root, "")
		a := r.create(p)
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

func TestRecoveredMessagesChargeOneWake(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		id, child, task := r.begin(p)
		r.reply(id, p, task, "answer")
		done(child, "")
		done(root, "")
		ack(root, r.input(root))
		for _, text := range []string{"first", "second"} {
			r.send(id, p, text)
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
			if got := r.delivered(p, id); len(got) != 1 || got[0].Kind != "message" {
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
		p, root, _ := r.begin(User)
		a, sa, task := r.begin(p)
		r.begin(p)
		done(root, "")
		r.reply(a, p, task, "result")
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
		if !slices.Equal(in.Markers, retry.Markers) || strings.Count(retry.Text, "Other outstanding tasks:") != 1 {
			r.Fatal(retry)
		}
	})
}

func TestIdleCycleBehindBusyPath(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		time.Sleep(time.Millisecond) // DFS used to visit the root first, then the busy child.
		b, sb, _ := r.begin(p)
		c, sc, _ := r.begin(p)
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
		if in := r.input(root); !strings.Contains(in.Text, string(owed)) || strings.Contains(in.Text, "thread_send") {
			r.Fatal(in)
		}
		r.quiet(sc)
		r.quiet(sb)
	})
}

func TestOneNudgePerComponent(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		a, sa, _ := r.begin(p)
		b, sb, _ := r.begin(p)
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
		p, _, _ := r.begin(User)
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
		id, _, _ := r.begin(User)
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
		id, _, _ := r.begin(User)
		l := r.live[id]
		r.cfg.Delta = func(ID, core.Event) { r.Error("late delta published") }
		check(r.T, r.Stop(User, id, "", ""))
		r.event(id, l, core.Event{Kind: core.EvTextDelta, Text: "late"})
	})
}

func TestRetryClearsFailure(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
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
		id, s, _ := r.begin(User)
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
		p, _, _ := r.begin(User)
		a, s, task := r.begin(p)
		r.send(p, a, "budget blocked")
		r.reply(a, p, task, "final")
		done(s, "final")
		r.quiet(s)
		if r.field(task.Markers[0], "outcome") != "replied" {
			r.Fatal("blocked message prevented completion")
		}
	})
}

// Replay just the incremental events as a long-lived desktop client would.
// No full snapshot is sent when a related thread changes its name or state.
func TestIndexEventsMatchSnapshot(t *testing.T) {
	run(t, func(r *rig) {
		var after int64
		got := map[ID]Summary{}
		verify := func(stage string) {
			r.Helper()
			synctest.Wait()
			_, end, err := r.db.Bounds("index")
			check(r.T, err)
			for after < end {
				rows, err := r.db.Page("index", after, end)
				check(r.T, err)
				for _, row := range rows {
					var t Summary
					check(r.T, json.Unmarshal(row.Data, &t))
					got[t.ID], after = t, row.Seq
				}
			}
			all := r.Index().Threads
			if len(got) != len(all) {
				r.Fatalf("%s: have %d, want %d", stage, len(got), len(all))
			}
			for _, t := range all {
				if string(ledger.JSON(t)) != string(ledger.JSON(got[t.ID])) {
					r.Fatalf("%s: index event for %s diverged\n%s\n%s", stage, t.ID, ledger.JSON(got[t.ID]), ledger.JSON(t))
				}
			}
		}
		id, parent, _ := r.begin(User)
		verify("start")
		childID, child, task := r.begin(id)
		done(parent, "waiting")
		verify("delegated")
		check(r.T, r.Rename(childID, "review", ""))
		verify("renamed the target")
		key := ask(child, false)
		ack(parent, r.input(parent))
		verify("asked")
		check(r.T, r.Answer(r.Context(), id, key, []string{"Local", "quick"}))
		done(parent, "waiting")
		done(child, "prepared")
		verify("answered")
		check(r.T, r.Rename(id, "dispatcher", ""))
		verify("renamed the requester")
		check(r.T, r.editThread(id, "", func(t *Thread) error {
			t.Paused = true
			return nil
		}))
		verify("whole family paused")
		check(r.T, r.Reset(id, ""))
		verify("reset")
		r.reply(childID, id, task, "result")
		verify("replied")
		time.Sleep(debounce)
		ack(parent, r.input(parent))
		done(parent, "done")
		verify("settled")
		check(r.T, r.Archive(id, Archive{Archived: true}, ""))
		verify("archived")
	})
}

func TestNativeTranscriptLifecycle(t *testing.T) {
	run(t, func(r *rig) {
		owner, harness, _ := r.begin(User)
		a := &core.Agent{ID: "worker-1", Model: "reader", Name: "audit"}
		harness.Emit(core.Event{Agent: a, Kind: core.EvTurnStarted})
		harness.Emit(core.Event{Agent: a, Kind: core.EvInput, Text: "audit this"})
		harness.Emit(core.Event{Agent: a, Kind: core.EvMessage, Text: "found the issue"})
		synctest.Wait()
		index := r.Index()
		if len(index.Threads) != 2 || len(r.List(owner)) != 0 {
			r.Fatal(index)
		}
		var id ID
		for _, summary := range index.Threads {
			if summary.NativeAgent && summary.Parent == owner && summary.Name == "audit" {
				id = summary.ID
			}
		}
		if id == "" {
			r.Fatal(index)
		}
		hits, err := r.SearchThread(r.Context(), "audit this", id, 0, 10)
		check(r.T, err)
		if len(hits.Hits) != 1 || hits.Hits[0].Message != "" || hits.Hits[0].Seq == 0 {
			r.Fatal("native input did not resolve by sequence", hits)
		}
		if _, err := r.Send(User, Send{To: id, Message: "extra"}, ""); !errors.Is(err, errNativeAgent) {
			r.Fatal("input to a native transcript", err)
		}
		if _, err := r.Create(id, Spawn{Task: "extra"}, ""); err == nil {
			r.Fatal("spawned from a native transcript")
		}
		if err := r.Configure(id, SettingsPatch{}, ""); !errors.Is(err, errNativeAgent) {
			r.Fatal("configured native transcript", err)
		}
		if _, err := r.Fork(id, Fork{Mode: "side"}, ""); !errors.Is(err, errNativeAgent) {
			r.Fatal("forked native transcript", err)
		}
		if err := r.Stop(User, id, "", ""); !errors.Is(err, errNativeAgent) {
			r.Fatal("stopped just the native transcript", err)
		}
		check(r.T, r.Stop(User, owner, "cancel", ""))
		r.restart()
		got := r.page(Read{Thread: id})
		if !strings.Contains(got, "audit this") || !strings.Contains(got, "found the issue") ||
			!strings.Contains(got, "interrupted") || !strings.Contains(got, "read-only") || r.state.Threads[id].State != ledger.Stopped {
			r.Fatal(got)
		}
		if strings.Contains(r.page(Read{Thread: owner}), "found the issue") {
			r.Fatal("subagent output leaked into the owner's transcript")
		}
	})
}

func TestUnreadSteeredResultIsQueued(t *testing.T) {
	run(t, func(r *rig) {
		results := r.submitResults()
		p := r.create(User)
		root := r.ready(p)
		in := r.input(root)
		results <- nil
		ack(root, in)
		id := r.create(p)
		s := r.ready(id)
		time.Sleep(debounce)
		task := r.input(s)
		results <- nil
		ack(s, task)
		result, err := r.Send(id, Send{To: p, Message: "the only copy", ReplyTo: task.Markers[0], Steer: true}, "")
		check(r.T, err)
		if !r.input(root).Steer {
			r.Fatal("missing steer")
		}
		root.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeInterrupted})
		synctest.Wait()
		results <- fmt.Errorf("%w: interrupted before read", core.ErrRejected)
		time.Sleep(2 * debounce)
		r.quiet(root)
		if r.field(result, "state") != ledger.Stored {
			r.Fatal("lost unread result", r.field(result, "data"))
		}
		r.send(User, p, "resume")
		in = r.input(root)
		results <- nil
		ack(root, in)
		done(root, "ready")
		in = r.input(root)
		if in.Steer || !slices.Equal(in.Markers, []core.MessageID{result}) || strings.Count(in.Text, "the only copy") != 1 {
			r.Fatal(in)
		}
		results <- nil
		ack(root, in)
		done(root, "received")
		r.quiet(root)
		if r.field(result, "state") != ledger.Settled {
			r.Fatal("not delivered")
		}
	})
}

func TestFailedThreadDeclinesAssignment(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User)
		id, s, _ := r.begin(User)
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "offline"})
		synctest.Wait()
		if _, err := r.Send(p, Send{To: id, Message: "task", NeedsReply: true}, ""); err == nil {
			r.Fatal("queued assignment on a failed thread")
		}
		r.send(User, id, "resume")
		ack(s, r.input(s))
		_, err := r.Send(p, Send{To: id, Message: "task", NeedsReply: true}, "")
		check(r.T, err)
	})
}

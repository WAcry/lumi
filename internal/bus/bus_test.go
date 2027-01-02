package bus

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type rig struct {
	*testing.T
	*Bus
	adapter *fake.Adapter
	path    string
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Most tests don't need the version that a triage edit returns.
func failure(_ uint64, err error) error { return err }

func run(t *testing.T, f func(*rig)) {
	home := t.TempDir()
	t.Setenv("LUMI_HOME", home)
	synctest.Test(t, func(t *testing.T) {
		r := &rig{T: t, path: filepath.Join(os.Getenv("LUMI_HOME"), "lumi.db"), adapter: &fake.Adapter{Opened: make(chan *fake.Session, 32)}}
		r.startBus()
		defer func() { r.Close(); check(t, r.db.Close()) }()
		f(r)
	})
}
func (r *rig) startBus() {
	db, err := ledger.Open(r.path)
	check(r.T, err)
	r.Bus, err = Open(db, Config{Default: "fake", Instances: map[string]core.Instance{"fake": {Harness: fake.Harness}}, Open: func(ctx context.Context, t Thread) (core.Session, func(), error) {
		s, err := r.adapter.Open(ctx, core.SessionSpec{Thread: t.ID, NativeID: t.NativeID, Settings: t.Settings})
		return s, nil, err
	}})
	check(r.T, err)
}
func (r *rig) restart() { r.Close(); check(r.T, r.db.Close()); r.startBus() }
func (r *rig) create(from ID) ID {
	id, err := r.Create(from, Spawn{Task: "hello", Name: "worker"}, "")
	check(r.T, err)
	return id
}
func (r *rig) ready(id ID) *fake.Session {
	r.Helper()
	synctest.Wait()
	select {
	case s := <-r.adapter.Opened:
		if s.Spec.Thread != id {
			r.Fatalf("opened %s, want %s", s.Spec.Thread, id)
		}
		s.Emit(core.Event{Kind: core.EvReady})
		synctest.Wait()
		return s
	default:
		r.Fatal("no session for ", id)
		return nil
	}
}
func (r *rig) input(s *fake.Session) core.Input {
	r.Helper()
	synctest.Wait()
	select {
	case in := <-s.Inputs:
		return in
	default:
		r.Fatal("no input for ", s.Spec.Thread)
		return core.Input{}
	}
}
func (r *rig) quiet(s *fake.Session) {
	r.Helper()
	synctest.Wait()
	select {
	case in := <-s.Inputs:
		r.Fatalf("unexpected input %+v", in)
	default:
	}
}
func ack(s *fake.Session, in core.Input) {
	if !in.Steer {
		s.Emit(core.Event{Kind: core.EvTurnStarted, Origin: in.Origin})
	}
	s.Emit(core.Event{Kind: core.EvInput, Markers: in.Markers, Origin: in.Origin, Text: in.Text})
	synctest.Wait()
}
func done(s *fake.Session, text string) {
	s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: text})
	synctest.Wait()
}
func (r *rig) begin(from ID) (ID, *fake.Session, core.Input) {
	r.Helper()
	id := r.create(from)
	s := r.ready(id)
	if from != User {
		time.Sleep(debounce)
	}
	in := r.input(s)
	ack(s, in)
	return id, s, in
}
func (r *rig) send(from, to ID, text string) core.MessageID {
	r.Helper()
	id, err := r.Send(from, Send{To: to, Message: text}, "")
	check(r.T, err)
	return id
}
func (r *rig) field(id core.MessageID, column string) string {
	var value string
	check(r.T, r.db.QueryRow("SELECT "+column+" FROM messages WHERE id=?", id).Scan(&value))
	return value
}

func TestDelivery(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		id := r.create(User)
		s := r.ready(id)
		in := r.input(s)
		if in.Text != "hello" || in.Origin != core.OriginUser || in.Steer || r.field(in.Markers[0], "state") != "delivering" {
			t.Fatal(in)
		}
		ack(s, in)
		if r.field(in.Markers[0], "state") != "in_context" {
			t.Fatal("missing ack")
		}
		child := r.create(id)
		r.send(child, id, "normal")
		r.send(User, id, "new user text")
		r.quiet(s)
		_, err := r.Send(child, Send{To: id, Message: "steer", Steer: true}, "")
		check(t, err)
		steer := r.input(s)
		if !steer.Steer || steer.Origin != core.OriginAgent || !strings.Contains(steer.Text, fmt.Sprintf(`from="%s" kind="message"`, child)) || strings.Contains(steer.Text, "worker") ||
			strings.Contains(steer.Text, "needs-reply") {
			t.Fatal(steer)
		}
		ack(s, steer)
		done(s, "result")
		next := r.input(s)
		if next.Text != "new user text" {
			t.Fatal(next)
		}
		ack(s, next)
		done(s, "ok")
		if !strings.Contains(r.input(s).Text, "normal") {
			t.Fatal("did not flush unread")
		}
		if r.field(in.Markers[0], "state") != "settled" {
			t.Fatal("not settled")
		}
	})
}

func TestOneHintPerRequestedReply(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		id, child, task := r.begin(p)
		want := fmt.Sprintf(`thread_send(to="%s", reply_to="%s"`, p, task.Markers[0])
		if !strings.Contains(task.Text, "Your parent thread "+string(p)+" created you") || !strings.Contains(task.Text, want) || !strings.Contains(task.Text, "without reply_to") {
			r.Fatal(task.Text)
		}
		for _, body := range []string{"one", "two"} {
			_, err := r.Send(id, Send{To: p, Message: body, NeedsReply: true}, "")
			check(r.T, err)
		}
		r.send(id, p, "FYI")
		done(parent, "")
		in := r.input(parent)
		if strings.Count(in.Text, `needs-reply="true"`) != 2 || strings.Count(in.Text, "Reply with thread_send") != 2 ||
			!strings.HasSuffix(in.Text, "kind=\"message\">\nFYI\n</lumi-message>") {
			r.Fatal(in.Text)
		}
		for _, marker := range in.Markers[:2] {
			if !strings.Contains(in.Text, fmt.Sprintf(`reply_to="%s"`, marker)) {
				r.Fatal(in.Text)
			}
		}
		r.send(p, id, "another detail")
		done(child, "")
		next := r.input(child)
		if strings.Contains(next.Text, "parent") || strings.Contains(next.Text, "reply_to") || strings.Contains(next.Text, "waiting") {
			r.Fatal(next)
		}
	})
}

func TestDebounceAndInterrupt(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		id, s, _ := r.begin(User)
		child := r.create(id)
		done(s, "")
		for i := range 5 {
			r.send(child, id, fmt.Sprint(i))
			r.quiet(s)
			time.Sleep(time.Second)
		}
		in := r.input(s)
		if len(in.Markers) != 5 {
			t.Fatal(in)
		}
		ack(s, in)
		check(t, r.Interrupt(t.Context(), id, r.state.Threads[id].Turn))
		synctest.Wait()
		_, err := r.Send(child, Send{To: id, Message: "held", Steer: true}, "")
		check(t, err)
		time.Sleep(10 * time.Second)
		r.quiet(s)
		r.send(User, id, "continue")
		in = r.input(s)
		if in.Text != "continue" {
			t.Fatal(in)
		}
		ack(s, in)
		done(s, "")
		ack(s, r.input(s))
		done(s, "")
		r.send(child, id, "a")
		time.Sleep(time.Second)
		r.send(child, id, "b")
		time.Sleep(time.Second)
		r.quiet(s)
		time.Sleep(time.Second)
		if len(r.input(s).Markers) != 2 {
			t.Fatal("debounce")
		}
	})
}

func (r *rig) reply(from, to ID, task core.Input, text string) core.MessageID {
	r.Helper()
	id, err := r.Send(from, Send{To: to, Message: text, ReplyTo: task.Markers[0]}, "")
	check(r.T, err)
	return id
}

func TestRepliesSettleOnlyTheAddressedMessage(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		a, sa, task := r.begin(p)
		done(root, "")
		q, err := r.Send(p, Send{To: a, Message: "second", NeedsReply: true}, "")
		check(r.T, err)
		if _, err = r.Send(a, Send{To: p, ReplyTo: q, Message: "too early"}, ""); err == nil || !strings.Contains(err.Error(), string(task.Markers[0])) {
			r.Fatal(err)
		}
		r.send(a, p, "milestone")
		if r.field(task.Markers[0], "state") != ledger.InContext {
			r.Fatal("a progress message settled the task")
		}
		done(sa, "private final")
		next := r.input(sa)
		ack(sa, next)
		mid := r.reply(a, p, task, "explicit")
		r.reply(a, p, task, "supplement")
		if r.field(task.Markers[0], "outcome") != "replied" || r.field(q, "state") != ledger.InContext {
			r.Fatal("wrong request settled")
		}
		if _, err = r.Send(a, Send{To: a, ReplyTo: task.Markers[0], Message: "misaddressed"}, ""); err == nil {
			r.Fatal("answered someone else's message")
		}
		time.Sleep(debounce)
		in := r.input(root)
		if len(in.Markers) != 3 || in.Markers[1] != mid || strings.Contains(in.Text, "private final") ||
			!strings.Contains(in.Text, "supplement") || !strings.Contains(in.Text, "milestone") {
			r.Fatal(in)
		}
		r.reply(a, p, next, "second answer")
		done(sa, "")
		if r.field(q, "outcome") != "replied" {
			r.Fatal("second request not settled")
		}
	})
}

func TestNestedWaitAndSibling(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User)
		a, sa, task := r.begin(p)
		b, _, _ := r.begin(p)
		grand, sg, grandTask := r.begin(a)
		done(root, "")
		done(sa, "waiting")
		if r.field(task.Markers[0], "state") != "in_context" || !strings.Contains(r.List(p)[0].Status, string(grand)) {
			t.Fatal("replied while waiting")
		}
		r.reply(grand, a, grandTask, "grand")
		done(sg, "grand")
		time.Sleep(debounce)
		ack(sa, r.input(sa))
		r.reply(a, p, task, "last")
		done(sa, "last")
		time.Sleep(debounce)
		in := r.input(root)
		if len(in.Markers) != 2 || !strings.Contains(in.Text, "last") || !strings.Contains(in.Text, string(b)) || !strings.Contains(in.Text, `kind="note"`) {
			t.Fatal(in)
		}
		ack(root, in)
		got := r.delivered(p, in.Markers[0])
		want := core.Delivered{ID: in.Markers[0], From: a, Kind: "reply", ReplyTo: task.Markers[0], Text: "last"}
		if len(got) != 2 || got[0] != want || got[1].ID != in.Markers[1] || got[1].From != lumi ||
			got[1].Kind != "note" || !strings.HasPrefix(got[1].Text, "Other outstanding tasks: ") {
			t.Fatal(got)
		}
	})
}

func (r *rig) delivered(id ID, marker core.MessageID) []core.Delivered {
	r.Helper()
	seq, err := r.db.ContextSeq(id, marker)
	check(r.T, err)
	rows, err := r.db.Page("thread/"+string(id), seq-1, seq)
	check(r.T, err)
	var e core.Event
	check(r.T, json.Unmarshal(rows[0].Data, &e))
	return e.Delivered
}

func (r *rig) wakes(id ID) int {
	r.Helper()
	thread, _, err := r.Lookup(id)
	check(r.T, err)
	return thread.Wakes
}

func TestDeliveredOnRecovery(t *testing.T) {
	run(t, func(r *rig) {
		p, root, user := r.begin(User)
		if len(r.delivered(p, user.Markers[0])) != 0 {
			r.Fatal("user input marked as delivered")
		}
		child := r.create(p)
		done(root, "")
		s := r.ready(child)
		time.Sleep(debounce)
		m := r.input(s).Markers[0]
		r.adapter.Has = func(id core.MessageID) (bool, error) { return m == id, nil }
		r.restart()
		r.ready(child)
		got := r.delivered(child, m)
		if len(got) != 1 || got[0] != (core.Delivered{ID: m, From: p, Kind: "task", Text: "hello"}) {
			r.Fatal(got)
		}
		if r.wakes(p) != 1 || r.wakes(child) != 0 {
			r.Fatal("recovered task must charge the root")
		}
	})
}
func TestFailureAndStop(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User)
		a, sa, task := r.begin(p)
		done(root, "")
		sa.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "bad"})
		synctest.Wait()
		if r.field(task.Markers[0], "state") != "in_context" || len(r.Index().Inbox) != 1 {
			t.Fatal(r.Index())
		}
		r.send(User, a, "retry")
		ack(sa, r.input(sa))
		_, _, grand := r.begin(a)
		failure := r.input(root)
		if !strings.Contains(failure.Text, "failed before replying") {
			r.Fatal(failure)
		}
		ack(root, failure)
		done(root, "")
		if r.Stop(a, p, "", "") == nil {
			t.Fatal("stopped parent")
		}
		check(t, r.Stop(User, a, "stop", ""))
		time.Sleep(debounce)
		if !strings.Contains(r.input(root).Text, "was stopped") || r.field(task.Markers[0], "outcome") != "stopped" || r.field(grand.Markers[0], "outcome") != "stopped" {
			t.Fatal("stop propagation")
		}
	})
}
func TestListIsFocusedButIDsWorkAcrossTrees(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User)
		a, sa, _ := r.begin(p)
		b, sb, _ := r.begin(p)
		other, _, _ := r.begin(User)
		if len(r.List(a)) != 1 {
			r.Fatal("sibling leaked")
		}
		if _, err := r.Read(Read{Thread: other}); err != nil {
			r.Fatal(err)
		}
		r.send(a, b, "mention "+string(other))
		done(sb, "")
		if len(r.List(b)) != 1 {
			r.Fatal("contact before delivery")
		}
		ack(sb, r.input(sb))
		if len(r.List(b)) != 2 {
			r.Fatal("expected parent and sender only", r.List(b))
		}
		r.send(b, a, "reply")
		done(sa, "")
		ack(sa, r.input(sa))
		r.send(User, a, string(other))
		done(sa, "")
		ack(sa, r.input(sa))
		if len(r.List(a)) != 3 {
			r.Fatal(r.List(a))
		}
		if _, err := r.Send(b, Send{To: "missing", Message: "invalid"}, ""); err == nil {
			r.Fatal("unknown thread")
		}
		if err := r.Stop(b, a, "", ""); err == nil {
			r.Fatal("sibling was allowed to stop a peer")
		}
		r.restart()
		if len(r.List(a)) != 3 {
			r.Fatal("lost contacts on restart")
		}
	})
}
func TestDeadlock(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User)
		a, sa, _ := r.begin(p)
		id, err := r.Send(a, Send{To: p, Message: "question", NeedsReply: true}, "")
		check(t, err)
		done(root, "")
		ack(root, r.input(root))
		done(sa, "waiting")
		done(root, "waiting")
		time.Sleep(debounce)
		n := r.input(root)
		if !strings.Contains(n.Text, string(id)) || strings.Contains(n.Text, "thread_send") || n.Origin != core.OriginLumi || len(r.Index().Inbox) != 0 {
			t.Fatal(n, r.Index())
		}
		ack(root, n)
		r.snooze(p, "forever")
		done(root, "waiting")
		time.Sleep(5 * time.Second)
		r.quiet(root)
		r.wantSnooze(p, "")
		if len(r.Index().Inbox) != 1 {
			t.Fatal(r.Index())
		}
		r.snooze(p, "forever")
		r.wantSnooze(p, "forever")
		version := r.summary(p).TriageVersion
		check(t, r.Rename(p, "renamed", ""))
		if r.summary(p).TriageVersion != version {
			t.Fatal("rebuilding the same cycle warning changed the reminder version")
		}
	})
}
func TestRequestAndBudget(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		r.cfg.Budget = 1
		p, root, _ := r.begin(User)
		a, child, task := r.begin(p)
		root.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "1", Kind: core.RequestQuestion, Questions: []core.Question{{ID: "place", Text: "where?"}}}})
		synctest.Wait()
		key := r.Index().Inbox[0].Request.ID
		check(t, r.Resolve(t.Context(), key, core.Resolution{}, []string{"here"}))
		if (<-root.Resolved).Answers["place"] != "here" || r.Resolve(t.Context(), key, core.Resolution{}, nil) == nil {
			t.Fatal("resolution")
		}
		done(root, "")
		r.snooze(p, "forever")
		r.reply(a, p, task, "result")
		done(child, "result")
		time.Sleep(debounce)
		r.quiet(root)
		r.wantSnooze(p, "")
		if len(r.Index().Inbox) != 1 || !strings.Contains(r.Index().Inbox[0].Title, "budget used up") {
			t.Fatal(r.Index())
		}
		paused := r.summary(p).TriageVersion
		r.send(User, a, "reset")
		ack(child, r.input(child))
		if got := r.summary(p).TriageVersion; got != paused+1 {
			t.Fatal("budget reset did not invalidate the paused menu", paused, got)
		}
		if !strings.Contains(r.input(root).Text, "result") {
			t.Fatal("not resumed")
		}
	})
}
func TestQueue(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, _, _ := r.begin(User)
		var first *fake.Session
		for i := range 5 {
			_, s, _ := r.begin(p)
			if i == 0 {
				first = s
			}
		}
		id := r.create(p)
		if r.List(p)[5].State != ledger.Queued {
			t.Fatal(r.List(p))
		}
		done(first, "")
		s := r.ready(id)
		time.Sleep(debounce)
		ack(s, r.input(s))
		if !r.List(p)[0].Loaded {
			t.Fatal("idle process unloaded")
		}
	})
}

func TestRecovery(t *testing.T) {
	for _, found := range []bool{false, true} {
		t.Run(fmt.Sprint(found), func(t *testing.T) {
			run(t, func(r *rig) {
				t := r.T
				idle, old, _ := r.begin(User)
				done(old, "")
				id, s, _ := r.begin(User)
				m := r.send(User, id, "retry me")
				done(s, "")
				r.input(s)
				checked := make(chan core.MessageID, 1)
				r.adapter.Has = func(marker core.MessageID) (bool, error) { checked <- marker; return found, nil }
				machine := r.db.Machine
				r.restart()
				resumed := r.ready(id)
				if r.wakes(id) != 0 {
					t.Fatal("charged for user input on recovery")
				}
				if <-checked != m || resumed.Spec.NativeID != s.NativeID() || machine != r.db.Machine {
					t.Fatal("wrong resume")
				}
				if !found {
					in := r.input(resumed)
					if in.Text != "retry me" {
						t.Fatal(in)
					}
					ack(resumed, in)
					done(resumed, "")
				}
				time.Sleep(debounce)
				if found {
					note := r.input(resumed)
					if !strings.Contains(note.Text, "Lumi restarted") || len(note.Markers) != 1 {
						t.Fatal(note)
					}
				} else {
					r.quiet(resumed)
				}
				if r.state.Threads[idle].Loaded || len(r.adapter.Opened) != 0 {
					t.Fatal("opened idle session")
				}
				r.send(User, idle, "hello")
				r.ready(idle)
			})
		})
	}
}

func TestRecoveryStartingAndPending(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, _, _ := r.begin(User)
		a := r.create(p)
		synctest.Wait()
		<-r.adapter.Opened
		r.send(a, p, "unread")
		r.restart()
		root, child := <-r.adapter.Opened, <-r.adapter.Opened
		root.Emit(core.Event{Kind: core.EvReady})
		child.Emit(core.Event{Kind: core.EvReady})
		synctest.Wait()
		time.Sleep(debounce)
		for _, session := range []*fake.Session{root, child} {
			in := r.input(session)
			if session.Spec.Thread == p {
				if len(in.Markers) != 2 || !strings.Contains(in.Text, "Lumi restarted") {
					t.Fatal(in)
				}
			} else if len(in.Markers) != 1 || strings.Contains(in.Text, "Lumi restarted") {
				t.Fatal(in)
			}
		}
	})
}
func TestBurstKeepsStartingSlots(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User)
		for range concurrency - 1 {
			id := r.create(p)
			r.ready(id)
		}
		queued := r.create(p)
		synctest.Wait()
		if len(r.adapter.Opened) != 0 || r.state.Threads[queued].State != ledger.Queued {
			r.Fatal("newly ready sessions lost their slot before first submit")
		}
	})
}

func TestPeerCycleUsesOldestRequest(t *testing.T) {
	run(t, func(r *rig) {
		a, sa, _ := r.begin(User)
		b, sb, _ := r.begin(User)
		_, err := r.Send(a, Send{To: b, Message: "one", NeedsReply: true}, "")
		check(r.T, err)
		time.Sleep(time.Millisecond)
		owed, err := r.Send(b, Send{To: a, Message: "two", NeedsReply: true}, "")
		check(r.T, err)
		done(sa, "")
		ack(sa, r.input(sa))
		done(sb, "")
		ack(sb, r.input(sb))
		done(sa, "")
		done(sb, "")
		time.Sleep(debounce)
		if n := r.input(sa); !strings.Contains(n.Text, string(owed)) {
			r.Fatal(n)
		}
		r.quiet(sb)
	})
}

func TestSessionDeathAndLookupFailure(t *testing.T) {
	run(t, func(r *rig) {
		p, s, _ := r.begin(User)
		m := r.send(User, p, "uncertain")
		done(s, "")
		r.input(s)
		s.Emit(core.Event{Kind: core.EvExited, Error: "unexpected process death"})
		synctest.Wait()
		if len(r.Index().Inbox) != 1 || r.Index().Threads[0].Loaded {
			r.Fatal(r.Index())
		}
		r.adapter.Has = func(core.MessageID) (bool, error) { return false, fmt.Errorf("lookup failed") }
		r.send(User, p, "resume")
		r.ready(p)
		if len(r.Index().Inbox) != 1 || r.field(m, "state") != ledger.Delivering {
			r.Fatal("unknown marker was resubmitted")
		}
		r.adapter.Has = func(core.MessageID) (bool, error) { return true, nil }
		r.send(User, p, "again")
		reopened := r.ready(p)
		if r.input(reopened).Text != "resume" || r.field(m, "state") != ledger.InContext {
			r.Fatal("confirmed input resubmitted")
		}
	})
}

func TestStopByParentAndRestartSettlement(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		a, _, task := r.begin(p)
		done(root, "")
		check(r.T, r.Stop(p, a, "enough", ""))
		time.Sleep(2 * debounce)
		r.quiet(root)
		if r.field(task.Markers[0], "outcome") != "stopped" {
			r.Fatal("missing outcome")
		}
		// Seed a stopped recipient with a previously unsettled request.
		_, err := r.db.Exec("UPDATE messages SET data=json_set(data,'$.state','in_context','$.outcome','') WHERE id=?", task.Markers[0])
		check(r.T, err)
		r.restart()
		resumed := r.ready(p)
		time.Sleep(debounce)
		if !strings.Contains(r.input(resumed).Text, "was stopped") || r.field(task.Markers[0], "outcome") != "stopped" {
			r.Fatal("missing recovery notice")
		}
	})
}

func TestDeepDelegationSharesLimitsAndStopsAtTheRightAncestor(t *testing.T) {
	run(t, func(r *rig) {
		root, parent, _ := r.begin(User)
		done(parent, "")
		ids := []ID{root}
		for i := 1; i <= 12; i++ {
			id, s, _ := r.begin(ids[i-1])
			done(s, "waiting")
			th := r.state.Threads[id]
			if th.Root != root || th.Depth != i || th.Permission != core.PermissionAsk {
				r.Fatal(th)
			}
			ids = append(ids, id)
		}
		if r.state.Threads[root].Wakes != 12 {
			r.Fatal("independent wake budget")
		}
		check(r.T, r.Stop(ids[4], ids[5], "closed", ""))
		synctest.Wait()
		for i, id := range ids {
			if (r.state.Threads[id].State == ledger.Stopped) != (i >= 5) {
				r.Fatalf("depth %d: %v", i, r.state.Threads[id])
			}
		}
	})
}

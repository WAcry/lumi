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
	"unicode/utf8"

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
func (r *rig) create(from ID, wake string) ID {
	id, err := r.Create(from, Spawn{Task: "hello", Name: "worker", Wake: wake}, "")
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
func (r *rig) begin(from ID, wake string) (ID, *fake.Session, core.Input) {
	r.Helper()
	id := r.create(from, wake)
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
		id := r.create(User, "")
		s := r.ready(id)
		in := r.input(s)
		if in.Text != "hello" || in.Origin != core.OriginUser || in.Steer || r.field(in.Markers[0], "state") != "delivering" {
			t.Fatal(in)
		}
		ack(s, in)
		if r.field(in.Markers[0], "state") != "in_context" {
			t.Fatal("missing ack")
		}
		child := r.create(id, "")
		r.send(child, id, "normal")
		r.send(User, id, "new user text")
		r.quiet(s)
		_, err := r.Send(child, Send{To: id, Message: "urgent", Urgent: true}, "")
		check(t, err)
		urgent := r.input(s)
		if !urgent.Steer || urgent.Origin != core.OriginAgent || !strings.Contains(urgent.Text, `from-name="worker" harness="fake"`) ||
			strings.Contains(urgent.Text, "needs-reply") {
			t.Fatal(urgent)
		}
		ack(s, urgent)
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

func TestReplyHint(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User, "")
		child, _, task := r.begin(p, "")
		if !strings.Contains(task.Text, `kind="task" needs-reply="true"`) || !strings.HasSuffix(task.Text, "</lumi-message>\n"+replyHint) {
			r.Fatal(task.Text)
		}
		for _, body := range []string{"one", "two"} {
			_, err := r.Send(child, Send{To: p, Message: body, NeedsReply: true}, "")
			check(r.T, err)
		}
		r.send(child, p, "FYI")
		done(root, "")
		in := r.input(root)
		if strings.Count(in.Text, `needs-reply="true"`) != 2 || strings.Count(in.Text, replyHint) != 1 ||
			!strings.HasSuffix(in.Text, "kind=\"message\">\nFYI\n</lumi-message>\n"+replyHint) {
			r.Fatal(in.Text)
		}
	})
}

func TestDebounceAndInterrupt(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		id, s, _ := r.begin(User, "")
		child := r.create(id, "")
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
		_, err := r.Send(child, Send{To: id, Message: "held", Urgent: true}, "")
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

func TestWakeAllAndExplicitReply(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User, "")
		a, sa, task := r.begin(p, "all")
		_, sb, _ := r.begin(p, "all")
		done(root, "")
		_, err := r.Send(a, Send{To: p, Message: "explicit", ReplyTo: task.Markers[0]}, "")
		check(t, err)
		done(sa, "must not repeat")
		time.Sleep(3 * time.Second)
		r.quiet(root)
		done(sb, "second")
		time.Sleep(debounce)
		in := r.input(root)
		if len(in.Markers) != 2 || strings.Contains(in.Text, "must not repeat") || !strings.Contains(in.Text, `kind="reply" reply-to="`+string(task.Markers[0])) ||
			!strings.Contains(in.Text, "second") || strings.Contains(in.Text, "needs-reply") {
			t.Fatal(in)
		}
	})
}
func TestNestedWaitAndSibling(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User, "")
		a, sa, task := r.begin(p, "")
		b, _, _ := r.begin(p, "")
		grand, sg, _ := r.begin(a, "")
		if _, err := r.Create(grand, Spawn{Task: "deep"}, ""); err == nil {
			t.Fatal("exceeded depth")
		}
		done(root, "")
		done(sa, "waiting")
		if r.field(task.Markers[0], "state") != "in_context" || !strings.Contains(r.List(p)[0].Status, string(grand)) {
			t.Fatal("replied while waiting")
		}
		done(sg, "grand")
		time.Sleep(debounce)
		ack(sa, r.input(sa))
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
			got[1].Kind != "note" || !strings.HasPrefix(got[1].Text, "Threads you started that are still working: ") {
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
		p, root, user := r.begin(User, "")
		if len(r.delivered(p, user.Markers[0])) != 0 {
			r.Fatal("user input marked as delivered")
		}
		child := r.create(p, "")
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
		p, root, _ := r.begin(User, "")
		a, sa, task := r.begin(p, "")
		done(root, "")
		sa.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeFailed, Error: "bad"})
		synctest.Wait()
		if r.field(task.Markers[0], "state") != "in_context" || len(r.Index().Inbox) != 1 {
			t.Fatal(r.Index())
		}
		r.send(User, a, "retry")
		ack(sa, r.input(sa))
		_, _, grand := r.begin(a, "")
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
func TestGrants(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, _, _ := r.begin(User, "")
		a, sa, _ := r.begin(p, "")
		b, sb, _ := r.begin(p, "")
		outsider, _, _ := r.begin(User, "")
		deny := func(from, to ID) {
			if _, err := r.Send(from, Send{To: to, Message: "no"}, ""); err == nil {
				t.Fatal("unexpected grant")
			}
			if _, err := r.Read(from, to, "status", ""); err == nil {
				t.Fatal("unexpected read")
			}
		}
		if len(r.List(a)) != 1 {
			t.Fatal("sibling leak")
		}
		r.send(p, a, string(b)+" "+string(outsider))
		done(sa, "")
		in := r.input(sa)
		deny(a, b)
		ack(sa, in)
		deny(a, outsider)
		r.send(a, b, "hello")
		done(sb, "")
		deny(b, a)
		ack(sb, r.input(sb))
		r.send(b, a, "reply")
		r.send(User, a, string(outsider))
		done(sa, "")
		ack(sa, r.input(sa))
		r.send(a, outsider, "ok")
		if len(r.List(a)) != 3 {
			t.Fatal(r.List(a))
		}
	})
}
func TestDeadlock(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, root, _ := r.begin(User, "")
		a, sa, _ := r.begin(p, "")
		id, err := r.Send(a, Send{To: p, Message: "question", NeedsReply: true}, "")
		check(t, err)
		done(root, "")
		ack(root, r.input(root))
		done(sa, "waiting")
		done(root, "waiting")
		time.Sleep(debounce)
		n := r.input(root)
		if !strings.Contains(n.Text, "reply_to="+string(id)) || n.Origin != core.OriginLumi || len(r.Index().Inbox) != 0 {
			t.Fatal(n, r.Index())
		}
		ack(root, n)
		done(root, "waiting")
		time.Sleep(5 * time.Second)
		r.quiet(root)
		if len(r.Index().Inbox) != 1 {
			t.Fatal(r.Index())
		}
	})
}
func TestRequestAndBudget(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		r.cfg.Budget = 1
		p, root, _ := r.begin(User, "")
		a, child, _ := r.begin(p, "")
		root.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "1", Kind: core.RequestQuestion, Questions: []core.Question{{ID: "place", Text: "where?"}}}})
		synctest.Wait()
		key := r.Index().Inbox[0].Request.ID
		check(t, r.Resolve(t.Context(), key, core.Resolution{}, []string{"here"}))
		if (<-root.Resolved).Answers["place"] != "here" || r.Resolve(t.Context(), key, core.Resolution{}, nil) == nil {
			t.Fatal("resolution")
		}
		done(root, "")
		done(child, "result")
		time.Sleep(debounce)
		r.quiet(root)
		if len(r.Index().Inbox) != 1 || !strings.Contains(r.Index().Inbox[0].Title, "budget used up") {
			t.Fatal(r.Index())
		}
		r.send(User, a, "reset")
		ack(child, r.input(child))
		if !strings.Contains(r.input(root).Text, "result") {
			t.Fatal("not resumed")
		}
	})
}
func TestQueue(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, _, _ := r.begin(User, "")
		var first *fake.Session
		for i := range 5 {
			_, s, _ := r.begin(p, "")
			if i == 0 {
				first = s
			}
		}
		id := r.create(p, "")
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
				idle, old, _ := r.begin(User, "")
				done(old, "")
				id, s, _ := r.begin(User, "")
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
				note := r.input(resumed)
				if !strings.Contains(note.Text, "Lumi restarted") || len(note.Markers) != 1 {
					t.Fatal(note)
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
		p, _, _ := r.begin(User, "")
		a := r.create(p, "")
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
			if in := r.input(session); len(in.Markers) != 2 || !strings.Contains(in.Text, "Lumi restarted") {
				t.Fatal(in)
			}
		}
	})
}
func TestRead(t *testing.T) {
	run(t, func(r *rig) {
		t := r.T
		p, _, _ := r.begin(User, "")
		a, s, _ := r.begin(p, "")
		s.Emit(core.Event{Kind: core.EvToolStarted, ItemID: "1", Tool: &core.ToolCall{Title: "test", Output: "private tail"}})
		s.Emit(core.Event{Kind: core.EvMessage, ItemID: "2", Text: "message"})
		synctest.Wait()
		read := func(mode, item string) string { v, err := r.Read(p, a, mode, item); check(t, err); return v }
		if x := read("", ""); !strings.Contains(x, "test") || strings.Contains(x, "private tail") || !strings.Contains(x, "still running") {
			t.Fatal(x)
		}
		if strings.Contains(read("new", ""), "message") || !strings.Contains(read("item", "1"), "private tail") || !strings.Contains(read("last", ""), "message") {
			t.Fatal("read modes")
		}
		const suffix = "\nThe thread is still running."
		const truncated = "\n[Truncated at 8 KB. Read again for the rest.]"
		first := strings.Repeat("x", 8192-len(truncated)-len(suffix))
		long := strings.Repeat("字", 4000)
		s.Emit(core.Event{Kind: core.EvMessage, Text: first})
		s.Emit(core.Event{Kind: core.EvMessage, ItemID: "3", Text: long})
		s.Emit(core.Event{Kind: core.EvMessage, Text: long})
		s.Emit(core.Event{Kind: core.EvMessage, Text: "after"})
		synctest.Wait()
		if x := read("new", ""); x != first+truncated+suffix || len(x) > 8192 {
			t.Fatal("stopped before item", len(x))
		}
		for _, tc := range []struct{ prefix, trailer string }{
			{"[3] 字", "\n[Item 3 is cut off at 8 KB. Read it in full with mode=item and item=3. Read again for anything after it.]"},
			{"字", "\n[This message is cut off at 8 KB. Read again for anything after it.]"},
		} {
			x := read("new", "")
			if len(x) > 8192 || len(x) < 8192-2 || !utf8.ValidString(x) ||
				!strings.HasPrefix(x, tc.prefix) || !strings.HasSuffix(x, tc.trailer+suffix) {
				t.Fatalf("cut off %q: %d bytes", tc.prefix, len(x))
			}
		}
		if !strings.Contains(read("item", "3"), long) || read("new", "") != "after"+suffix {
			t.Fatal("lost full item or cursor after truncation")
		}
		s.Emit(core.Event{Kind: core.EvMessage, ItemID: strings.Repeat("x", 4096), Text: long})
		synctest.Wait()
		if x := read("new", ""); len(x) > 8192 || !strings.HasSuffix(x, cutText+suffix) {
			t.Fatal("oversized item id", len(x))
		}
	})
}

func TestBurstKeepsStartingSlots(t *testing.T) {
	run(t, func(r *rig) {
		p, _, _ := r.begin(User, "")
		for range concurrency - 1 {
			id := r.create(p, "")
			r.ready(id)
		}
		queued := r.create(p, "")
		synctest.Wait()
		if len(r.adapter.Opened) != 0 || r.state.Threads[queued].State != ledger.Queued {
			r.Fatal("newly ready sessions lost their slot before first submit")
		}
	})
}

func TestPeerCycleUsesOldestRequest(t *testing.T) {
	run(t, func(r *rig) {
		a, sa, _ := r.begin(User, "")
		b, sb, _ := r.begin(User, "")
		for _, ref := range []struct {
			from, to ID
			session  *fake.Session
		}{{a, b, sa}, {b, a, sb}} {
			_, err := r.Send(User, Send{To: ref.from, Message: string(ref.to), Urgent: true}, "")
			check(r.T, err)
			ack(ref.session, r.input(ref.session))
		}
		synctest.Wait()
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
		p, s, _ := r.begin(User, "")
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
		p, root, _ := r.begin(User, "")
		a, _, task := r.begin(p, "")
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

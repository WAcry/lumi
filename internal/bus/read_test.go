package bus

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func (r *rig) page(q Read) string {
	r.Helper()
	text, err := r.Read(q)
	check(r.T, err)
	return text
}

func cursor(s string) string {
	m := regexp.MustCompile(`before="([^"]+)"`).FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	return m[1]
}

func TestReadTurns(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "first")
		long := strings.Repeat("detail 界", 2100)
		r.send(User, id, long)
		ack(s, r.input(s))
		s.Emit(core.Event{Kind: core.EvMessage, Text: "checking"})
		_, err := r.SendUser(UserSend{Send: Send{To: id, Message: "midturn", Steer: true}, Turn: r.summary(id).Turn}, "")
		check(r.T, err)
		ack(s, r.input(s))
		for i := range 135 {
			s.Emit(core.Event{Kind: core.EvToolStarted, ItemID: fmt.Sprint(i), Tool: &core.ToolCall{Title: "Shell:\n git status", Output: "hidden"}})
		}
		s.Emit(core.Event{Kind: core.EvMessage, Text: "second"})
		done(s, "second")
		r.send(User, id, "third")
		ack(s, r.input(s))
		s.Emit(core.Event{Kind: core.EvMessage, Text: "partial"})
		synctest.Wait()
		q := Read{Thread: id, Limit: 2}
		got := r.page(q)
		if !strings.Contains(got, "running") || strings.Contains(got, "first") || !strings.Contains(got, long) ||
			strings.Count(got, "--- Turn") != 2 || strings.Count(got, "Shell: git status") != 135 || strings.Contains(got, "hidden") ||
			!strings.Contains(got, "checking\nUser: midturn") || strings.Count(got, "second") != 1 ||
			strings.Index(got, "second") > strings.Index(got, "third") || !strings.Contains(got, "partial") || cursor(got) == "" {
			r.Fatalf("incorrect page: %.360s ... %s", got, got[len(got)-min(240, len(got)):])
		}
		if r.page(q) != got {
			r.Fatal("read consumed a shared cursor")
		}
		no := false
		q.IncludeTools = &no
		if strings.Contains(r.page(q), "Shell:") {
			r.Fatal("tools were not filtered")
		}
		done(s, "final")
		r.send(User, id, "later")
		ack(s, r.input(s))
		q.Before = cursor(got)
		if old := r.page(q); !strings.Contains(old, "first") || strings.Contains(old, "second") || cursor(old) != "" {
			r.Fatal(old)
		}
		if _, err = r.Read(Read{Thread: id, Before: "invalid"}); err == nil {
			r.Fatal("invalid cursor")
		}
	})
}

func TestReadClaudeInputAndMedia(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "previous result")
		path := filepath.Join(filepath.Dir(r.path), "native.jsonl")
		media := filepath.Join(filepath.Dir(r.path), "img.png")
		s.Emit(core.Event{Kind: core.EvInput, TurnID: "claude", Origin: core.OriginUser, Text: "photo", Parts: []core.Part{{Kind: core.PartImage, Path: media}}, NativePath: path})
		s.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "claude"})
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "p", Kind: core.RequestPermission, Title: "run build"}})
		synctest.Wait()
		check(r.T, r.Resolve(r.Context(), string(id)+"/p", core.Resolution{Message: "later"}, nil))
		done(s, "described")
		r.restart()
		got := r.page(Read{Thread: id, Limit: 1})
		for _, want := range []string{"User: photo", media, "User denied run build later", "described", path} {
			if !strings.Contains(got, want) {
				r.Fatal(got)
			}
		}
		if strings.Contains(got, "previous result") || strings.Contains(r.page(Read{Thread: id, Before: cursor(got)}), "photo") {
			r.Fatal(got)
		}
	})
}

func TestReadNestedForksAcrossPages(t *testing.T) {
	run(t, func(r *rig) {
		// Source and child each continue after the pinned fork point.
		source, root, _ := r.begin(User)
		done(root, "source-A")
		_, a, err := r.db.Bounds("thread/" + string(source))
		check(r.T, err)
		r.send(User, source, "after A")
		ack(root, r.input(root))
		done(root, "source-B")
		fork, err := r.Fork(source, Fork{Seq: a, Mode: "branch"}, "")
		check(r.T, err)
		r.restart()
		if inherited := r.page(Read{Thread: fork}); !strings.Contains(inherited, "source-A") || strings.Contains(inherited, "source-B") {
			r.Fatal(inherited)
		}
		r.send(User, fork, "branch request")
		branch := r.ready(fork)
		branch.Emit(core.Event{Kind: core.EvNotice, Text: "client startup warning"})
		ack(branch, r.input(branch))
		done(branch, "branch-C")
		leaf, err := r.Fork(fork, Fork{Mode: "branch"}, "")
		check(r.T, err)
		r.send(User, fork, "after C")
		ack(branch, r.input(branch))
		done(branch, "branch-D")
		r.send(User, leaf, "leaf request")
		tip := r.ready(leaf)
		ack(tip, r.input(tip))
		done(tip, "leaf-E")
		r.restart()
		got := r.page(Read{Thread: leaf})
		if strings.Count(got, "inherited from") != 2 || !strings.Contains(got, "source-A") || !strings.Contains(got, "client startup warning") || !strings.Contains(got, "branch-C") ||
			!strings.Contains(got, "leaf-E") || strings.Index(got, "source-A") > strings.Index(got, "branch-C") ||
			strings.Index(got, "branch-C") > strings.Index(got, "leaf-E") || strings.Contains(got, "source-B") || strings.Contains(got, "branch-D") ||
			strings.Contains(got, "after ") || cursor(got) != "" {
			r.Fatal(got)
		}
		q := Read{Thread: leaf, Limit: 1}
		for _, want := range []string{"leaf-E", "branch-C", "source-A"} {
			got := r.page(q)
			if !strings.Contains(got, want) || strings.Count(got, "--- Turn") != 1 {
				r.Fatalf("want %s, got %s", want, got)
			}
			q.Before = cursor(got)
			if q.Before != "" {
				if !strings.Contains(got, fmt.Sprintf("thread_read(thread=%q, before=%q)", leaf, q.Before)) || len(q.Before) > 42 {
					r.Fatal("missing continuation", got)
				}
				if _, err := r.Read(Read{Thread: source, Before: q.Before}); err == nil {
					r.Fatal("cursor used for wrong thread")
				}
			}
		}
		if q.Before != "" {
			r.Fatal("phantom page")
		}
		if _, err := r.Read(Read{Thread: leaf, Before: fmt.Sprintf("%s/%d", leaf, 1000000)}); err == nil {
			r.Fatal("read past fork")
		}
		check(r.T, r.editThread(source, "", func(t *Thread) error {
			t.Fork = &ledger.Fork{Source: leaf, Through: 1}
			return nil
		}))
		if _, err := r.Read(Read{Thread: leaf}); err == nil {
			r.Fatal("fork cycle")
		}
	})
}

func TestSearchPinnedHistory(t *testing.T) {
	run(t, func(r *rig) {
		root, parent, _ := r.begin(User)
		done(parent, "ready")
		write := func(id ID, s *fake.Session, text string) (*fake.Session, core.MessageID) {
			m := r.send(User, id, "needle "+text)
			if s == nil {
				s = r.ready(id)
			}
			ack(s, r.input(s))
			done(s, "ok")
			return s, m
		}
		_, a := write(root, parent, "A")
		fork, err := r.Fork(root, Fork{Mode: "branch"}, "")
		check(r.T, err)
		write(root, parent, "hidden later on root")
		branch, b := write(fork, nil, "B")
		leaf, err := r.Fork(fork, Fork{Mode: "side"}, "")
		check(r.T, err)
		write(fork, branch, "hidden later on branch")
		_, c := write(leaf, nil, "C")
		write(root, parent, "also hidden")
		r.restart()
		var cursor int64
		for _, want := range []struct {
			id  ID
			msg core.MessageID
		}{{leaf, c}, {fork, b}, {root, a}} {
			page, err := r.SearchThread(r.Context(), "needle", leaf, cursor, 1)
			check(r.T, err)
			if len(page.Hits) != 1 || page.Hits[0].Message != want.msg || page.Hits[0].Thread != want.id ||
				page.Hits[0].Seq == 0 || (page.Cursor == 0) != (want.id == root) {
				r.Fatalf("wanted %s at %s, got %+v", want.msg, want.id, page)
			}
			cursor = page.Cursor
		}
		// The same inherited messages are visited in visible order, skipping
		// every user message added to a source after its fork boundary.
		_, _, scope, err := r.history(Read{Thread: leaf})
		check(r.T, err)
		var seqs []int64
		for i, msg := range []core.MessageID{c, b, a} {
			at, err := r.db.ContextSeq(scope[i].Thread, msg)
			check(r.T, err)
			seqs = append(seqs, at+scope[i].Offset)
		}
		for i := 1; i < len(seqs); i++ {
			before, err := r.UserMessage(r.Context(), leaf, seqs[i-1], "previous")
			check(r.T, err)
			after, err := r.UserMessage(r.Context(), leaf, seqs[i], "next")
			check(r.T, err)
			if before != seqs[i] || after != seqs[i-1] {
				r.Fatalf("visible prompts %v: got %d before %d", seqs, before, after)
			}
		}
		global, err := r.Search(r.Context(), "needle", 0)
		check(r.T, err)
		total := 0
		for _, c := range global.Conversations {
			total += c.Count
		}
		if len(global.Conversations) != 3 || total != 6 {
			r.Fatal("global search duplicated or missed a local event", global)
		}
	})
}

func TestDelegationIsNotAFork(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		done(parent, "private history")
		a, _, task := r.begin(p)
		r.reply(a, p, task, "report")
		got := r.page(Read{Thread: a})
		if strings.Contains(got, "private history") || strings.Contains(got, "inherited") || !strings.Contains(got, "To "+string(p)) || !strings.Contains(got, "report") || strings.Contains(got, "thread_send(") {
			r.Fatal(got)
		}
	})
}

func TestForkIsAnIndependentConversation(t *testing.T) {
	run(t, func(r *rig) {
		parent, p, _ := r.begin(User)
		child, s, _ := r.begin(parent)
		if _, err := r.Fork(child, Fork{Mode: "branch"}, ""); err == nil {
			r.Fatal("forked incomplete turn")
		}
		s.Emit(core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, ForkPoint: "native-A", Text: "A"})
		synctest.Wait()
		_, end, err := r.db.Bounds("thread/" + string(child))
		check(r.T, err)
		if _, err := r.Fork(child, Fork{Seq: end - 1, Mode: "branch"}, ""); err == nil {
			r.Fatal("forked at arbitrary event")
		}
		r.send(User, child, "private")
		ack(s, r.input(s))
		f, err := r.Fork(child, Fork{Mode: "branch"}, "")
		check(r.T, err)
		branch, live, err := r.Lookup(f)
		check(r.T, err)
		if branch.Parent != "" || branch.Root != f || live != nil || branch.NativeID != "" || branch.Loaded || branch.Depth != 0 || len(branch.Requests) != 0 ||
			branch.Fork.Source != child || branch.Fork.Through != end || branch.Fork.Native.Session != s.NativeID() || branch.Fork.Native.Point != "native-A" {
			r.Fatalf("bad fork: %+v", branch)
		}
		if list := r.List(f); len(list) != 1 || list[0].ID != child {
			r.Fatal(list)
		}
		if got := r.page(Read{Thread: f}); strings.Contains(got, "private") || strings.Contains(got, "owes a reply") {
			r.Fatal(got)
		}
		done(p, "wait for child")
		check(r.T, r.Stop(User, parent, "closed", ""))
		r.send(User, f, "independent")
		fresh := r.ready(f)
		ack(fresh, r.input(fresh))
		done(fresh, "branch result")
		if got := r.page(Read{Thread: f}); !strings.Contains(got, "branch result") || strings.Contains(got, "closed") {
			r.Fatal(got)
		}
	})
}

func TestReadBetweenClaudeInputAndTurnStart(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "previous")
		s.Emit(core.Event{Kind: core.EvInput, TurnID: "next", Origin: core.OriginUser, Text: "incoming"})
		synctest.Wait()
		got := r.page(Read{Thread: id, Limit: 1})
		if strings.Contains(got, "previous") || !strings.Contains(got, "incoming") || cursor(got) == "" {
			r.Fatal(got)
		}
		s.Emit(core.Event{Kind: core.EvTurnStarted, TurnID: "next"})
		done(s, "done")
		if old := r.page(Read{Thread: id, Before: cursor(got)}); strings.Contains(old, "incoming") || !strings.Contains(old, "previous") {
			r.Fatal(old)
		}
	})
}

func TestReadLateAnswerOncePerPage(t *testing.T) {
	for _, byUser := range []bool{false, true} {
		run(t, func(r *rig) {
			p, parent, _ := r.begin(User)
			id, s, _ := r.begin(p)
			key := ask(s, true)
			ack(parent, r.input(parent))
			done(s, "still need your choice")
			if byUser {
				check(r.T, r.Resolve(r.Context(), key, core.Resolution{}, []string{"Local", "chosen by user"}))
			} else {
				check(r.T, r.Answer(r.Context(), p, key, []string{"Local", "chosen by planner"}))
			}
			ack(s, r.input(s))
			done(s, "done")
			for _, limit := range []int{1, 2} {
				got := r.page(Read{Thread: id, Limit: limit})
				if strings.Count(got, "chosen by") != 1 || strings.Contains(got, "still need") != (limit == 2) {
					r.Fatal(got)
				}
			}
		})
	}
}

func TestSideChatsAndRevisions(t *testing.T) {
	run(t, func(r *rig) {
		id, s, first := r.begin(User)
		firstInput, err := r.db.ContextSeq(id, first.Markers[0])
		check(r.T, err)
		if _, err := r.Fork(id, Fork{Seq: firstInput, Mode: "edit"}, ""); err == nil {
			r.Fatal("edited a running turn")
		}
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(r.T, err)
		if f := r.state.Threads[side].Fork; f.Through != 0 || f.Native.Session != "" || f.Mode != "side" || f.Source != id {
			r.Fatal(f)
		}
		done(s, "first answer")
		point, err := r.db.ForkAt(id, 0)
		check(r.T, err)
		check(r.T, failure(r.Pin(id, true, 7, nil, "")))
		parts := []core.Part{{Kind: core.PartThread, ID: string(side)}, {Kind: core.PartText, Text: " compare this revision"}}
		_, err = r.SendUser(UserSend{Send: Send{To: id}, Parts: parts}, "")
		check(r.T, err)
		in := r.input(s)
		ack(s, in)
		input, err := r.db.ContextSeq(id, in.Markers[0])
		check(r.T, err)
		steer, err := r.SendUser(UserSend{Send: Send{To: id, Steer: true, Message: "later steering"}, Turn: r.summary(id).Turn}, "")
		check(r.T, err)
		ack(s, r.input(s))
		steered, err := r.db.ContextSeq(id, steer)
		check(r.T, err)
		done(s, "discarded answer")
		_, err = r.db.PutDraft("old-draft", id, "here", ledger.Draft{Parts: ledger.JSON([]core.Part{{Kind: core.PartText, Text: "kept draft"}})})
		check(r.T, err)
		if _, err = r.Fork(id, Fork{Seq: steered, Mode: "edit"}, ""); err == nil {
			r.Fatal("steer treated as turn start")
		}
		if _, err = r.Fork(id, Fork{Seq: point.Through, Mode: "edit"}, ""); err == nil {
			r.Fatal("copied assistant as a draft")
		}
		if _, err = r.Fork(id, Fork{Seq: point.Through, Mode: "unknown"}, ""); err == nil {
			r.Fatal("accepted unknown mode")
		}
		edit, err := r.Fork(id, Fork{Seq: input, Mode: "edit"}, "edit-once")
		check(r.T, err)
		if !r.state.Threads[id].Archived || r.state.Threads[id].Pinned || !r.state.Threads[edit].Pinned || r.state.Threads[edit].Order != 7 {
			r.Fatal("revision lost pin or archived wrong version")
		}
		if got := r.state.Threads[edit].Fork; got.Through != point.Through || got.Native != point.Native {
			r.Fatal(got)
		}
		if r.state.Threads[edit].Loaded || len(r.adapter.Opened) != 0 {
			r.Fatal("charged a model turn for editing")
		}
		check(r.T, r.Promote(side, nil, ""))
		if r.state.Threads[side].SideOf != "" || r.state.Threads[side].Fork.Mode != "side" || r.Promote(side, nil, "") == nil {
			r.Fatal("side chat promotion")
		}
		r.restart()
		if got := r.page(Read{Thread: edit}); !strings.Contains(got, "first answer") || strings.Contains(got, "revision") || strings.Contains(got, "later steering") {
			r.Fatal(got)
		}
		draft, err := r.db.Draft(edit, "here")
		check(r.T, err)
		if string(draft.Parts) != string(ledger.JSON(parts)) {
			r.Fatal(string(draft.Parts))
		}
		old, err := r.db.Draft(id, "here")
		check(r.T, err)
		if !strings.Contains(string(old.Parts), "kept draft") {
			r.Fatal(string(old.Parts))
		}
		if !strings.Contains(r.page(Read{Thread: id}), "discarded answer") {
			r.Fatal("old history lost")
		}
		if _, err := r.Fork(id, Fork{Seq: point.Through, Mode: "rollback"}, ""); err == nil {
			r.Fatal("accepted an unknown revision mode")
		}
		fresh, err := r.Fork(id, Fork{Seq: firstInput, Mode: "edit"}, "")
		check(r.T, err)
		if got := r.page(Read{Thread: fresh}); strings.Contains(got, "hello") || strings.Contains(got, "first answer") {
			r.Fatal(got)
		}
		plain, err := r.db.Draft(fresh, "here")
		check(r.T, err)
		if string(plain.Parts) != `[{"kind":"text","text":"hello"}]` {
			r.Fatal(string(plain.Parts))
		}
		forked, err := r.Fork(id, Fork{Seq: point.Through, Mode: "branch"}, "")
		check(r.T, err)
		r.send(User, forked, "first local")
		next := r.ready(forked)
		start := r.input(next)
		ack(next, start)
		done(next, "local answer")
		seq, err := r.db.ContextSeq(forked, start.Markers[0])
		check(r.T, err)
		redo, err := r.Fork(forked, Fork{Seq: seq, Mode: "edit"}, "")
		check(r.T, err)
		if page := r.page(Read{Thread: redo}); !strings.Contains(page, "first answer") || strings.Contains(page, "local answer") || r.state.Threads[redo].Fork.Native != point.Native {
			r.Fatal(page)
		}
	})
}

// Read the same locked snapshot the desktop receives. Pending deliveries
// can refresh the index on a timer even between two synchronous commands.
func (r *rig) summary(id ID) Summary {
	r.Helper()
	for _, item := range r.Index().Threads {
		if item.ID == id {
			return item
		}
	}
	r.Fatal("no summary for ", id)
	return Summary{}
}

func TestRevisionPreservesRelationships(t *testing.T) {
	run(t, func(r *rig) {
		parent, s, _ := r.begin(User)
		id, child, task := r.begin(parent)
		done(s, "waiting")
		done(child, "draft result")
		for _, owner := range []ID{parent, id} {
			point, err := r.db.ForkAt(owner, 0)
			check(r.T, err)
			if _, err := r.Fork(owner, Fork{Seq: point.Through, Mode: "edit"}, ""); err == nil {
				r.Fatal("archived a thread with a live assignment")
			}
			if r.summary(owner).CanRevise {
				r.Fatal("offered revision of a live assignment")
			}
		}
		r.reply(id, parent, task, "report")
		last, err := r.db.ForkAt(parent, 0)
		check(r.T, err)
		if _, err := r.Fork(parent, Fork{Seq: last.Through, Mode: "edit"}, ""); err == nil || r.summary(parent).CanRevise {
			r.Fatal("allowed revision before a queued reply arrived")
		}
		time.Sleep(debounce)
		ack(s, r.input(s))
		done(s, "received")
		msg := r.send(User, id, "refine")
		ack(child, r.input(child))
		done(child, "revised")
		point, err := r.db.ContextSeq(id, msg)
		check(r.T, err)
		rev, err := r.Fork(id, Fork{Seq: point, Mode: "edit"}, "")
		check(r.T, err)
		if got := r.state.Threads[rev]; got.Parent != parent || got.Root != parent || got.Depth != 1 || got.Fork.Source != id {
			r.Fatal(got)
		}
		side, err := r.Fork(parent, Fork{Mode: "side"}, "")
		check(r.T, err)
		r.send(User, side, "side comment")
		thread := r.ready(side)
		in := r.input(thread)
		ack(thread, in)
		done(thread, "side result")
		input, err := r.db.ContextSeq(side, in.Markers[0])
		check(r.T, err)
		updated, err := r.Fork(side, Fork{Seq: input, Mode: "edit"}, "")
		check(r.T, err)
		check(r.T, r.Stop(User, parent, "", ""))
		r.restart()
		if r.state.Threads[rev].State != ledger.Stopped {
			r.Fatal("revised child no longer stopped with its parent")
		}
		got := r.state.Threads[updated]
		if got.SideOf != parent || got.Fork.Source != side || got.Fork.Through != 0 || got.State != ledger.Idle || got.Root != updated {
			r.Fatal(got)
		}
		if text := r.page(Read{Thread: updated}); !strings.Contains(text, "received") || strings.Contains(text, "side comment") {
			r.Fatal(text)
		}
		check(r.T, r.Promote(updated, nil, ""))
		if r.state.Threads[updated].SideOf != "" || r.state.Threads[updated].Fork.Source != side {
			r.Fatal("promotion corrupted the fork point")
		}
	})
}

func TestRevisionRequiresNativeAgentsToFinish(t *testing.T) {
	run(t, func(r *rig) {
		p, s, first := r.begin(User)
		a, b := &core.Agent{ID: "a"}, &core.Agent{ID: "b"}
		for _, agent := range []*core.Agent{a, b} {
			s.Emit(core.Event{Kind: core.EvTurnStarted, Agent: agent})
		}
		done(s, "waiting")
		point, err := r.db.ContextSeq(p, first.Markers[0])
		check(r.T, err)
		for _, agent := range []*core.Agent{a, b} {
			if _, err := r.Fork(p, Fork{Seq: point, Mode: "edit"}, ""); err == nil || r.summary(p).CanRevise {
				r.Fatal("revised while agent active")
			}
			s.Emit(core.Event{Kind: core.EvTurnCompleted, Agent: agent, Outcome: core.OutcomeDone})
			synctest.Wait()
		}
		if !r.summary(p).CanRevise {
			r.Fatal("agent did not unblock revision")
		}
		_, err = r.Fork(p, Fork{Seq: point, Mode: "edit"}, "")
		check(r.T, err)
	})
}

func TestSideChatPreservesLastUsableNativePoint(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "usable")
		first, err := r.db.ForkAt(id, 0)
		check(r.T, err)
		r.send(User, id, "next")
		ack(s, r.input(s))
		// Bypass the fake session's automatic fork point.
		r.event(id, r.live[id], core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: "no native marker"})
		if !r.state.Threads[id].CanFork {
			r.Fatal("lost usable point")
		}
		_, last, err := r.db.Bounds("thread/" + string(id))
		check(r.T, err)
		if _, err := r.Fork(id, Fork{Seq: last, Mode: "branch"}, ""); err == nil {
			r.Fatal("silently moved an explicit boundary")
		}
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(r.T, err)
		if got := r.state.Threads[side].Fork; got.Through != first.Through || got.Native != first.Native {
			r.Fatal(got)
		}
		other, _, _ := r.begin(User)
		r.event(other, r.live[other], core.Event{Kind: core.EvTurnCompleted, Outcome: core.OutcomeDone, Text: "no point"})
		if _, err = r.Fork(other, Fork{Mode: "side"}, ""); err == nil {
			r.Fatal("silently discarded all completed history")
		}
	})
}

package bus

import (
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func ask(s *fake.Session, async bool) string {
	q := core.Request{Kind: core.RequestQuestion, ID: "req/1", Title: "Choice", Async: async, Questions: []core.Question{
		{ID: "env", Text: "Where?", Options: []core.Option{{Label: "Local", Description: "This computer"}, {Label: "Remote"}}},
		{ID: "why", Text: "Why?"},
	}}
	s.Emit(core.Event{Kind: core.EvRequest, Request: &q})
	synctest.Wait()
	return string(s.Spec.Thread) + "/" + q.ID
}

func TestParentAnswersAndThenReceivesExplicitReport(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		id, child, task := r.begin(p)
		other, _, _ := r.begin(User)
		done(parent, "")
		req := ask(child, false)
		in := r.input(parent)
		if in.Steer || !strings.Contains(in.Text, `kind="question"`) || !strings.Contains(in.Text, "Local — This computer") ||
			!strings.Contains(in.Text, "2. Why?") || !strings.Contains(in.Text, `thread_answer(request="`+req+`"`) || len(r.Index().Inbox) != 1 {
			r.Fatal(in)
		}
		ack(parent, in)
		answers := []string{"Local", "cheaper"}
		if r.Answer(r.Context(), other, req, answers) == nil || r.Answer(r.Context(), p, req, answers[:1]) == nil || r.Answer(r.Context(), p, req, []string{"x", " "}) == nil {
			r.Fatal("invalid answer accepted")
		}
		check(r.T, r.Answer(r.Context(), p, req, answers))
		got := <-child.Resolved
		if got.By != p || !strings.Contains(got.Attribution, "your parent agent") || got.Answers["env"] != "Local" || got.Answers["why"] != "cheaper" || len(child.Resolved) != 0 {
			r.Fatal(got)
		}
		synctest.Wait()
		if r.Resolve(r.Context(), req, core.Resolution{}, answers) == nil || len(r.Index().Inbox) != 0 ||
			r.field(task.Markers[0], "state") != ledger.InContext {
			r.Fatal("answer changed the wrong state")
		}
		done(parent, "continue")
		r.reply(id, p, task, "reviewed")
		done(child, "private")
		time.Sleep(debounce)
		if in := r.input(parent); !strings.Contains(in.Text, "reviewed") || strings.Contains(in.Text, "private") {
			r.Fatal(in)
		}
		if page := r.page(Read{Thread: id}); !strings.Contains(page, string(p)+` answered "Where?": Local`) || !strings.Contains(page, "cheaper") {
			r.Fatal(page)
		}
	})
}

func TestConcurrentUserAndAgentAnswers(t *testing.T) {
	for _, async := range []bool{false, true} {
		run(t, func(r *rig) {
			p, parent, _ := r.begin(User)
			id, child, _ := r.begin(p)
			key := ask(child, async)
			in := r.input(parent)
			if !in.Steer {
				r.Fatal("active parent should see a question promptly")
			}
			ack(parent, in)
			r.snooze(id, "forever")
			results := make(chan error, 2)
			go func() { results <- r.Answer(r.Context(), p, key, []string{"a", "b"}) }()
			go func() { results <- r.Resolve(r.Context(), key, core.Resolution{By: "forged"}, []string{"u", "v"}) }()
			a, b := <-results, <-results
			if (a == nil) == (b == nil) {
				r.Fatal(a, b)
			}
			synctest.Wait()
			var answeredByAgent bool
			if async {
				in = r.input(child)
				answeredByAgent = in.Origin == core.OriginAgent
				if !in.Steer || len(in.Markers) != 1 {
					r.Fatal(in)
				}
				if in.Origin == core.OriginUser {
					if len(in.Answers) != 2 || in.Answers[1].Answer != "v" {
						r.Fatal(in)
					}
				} else if !strings.Contains(in.Text, `kind="answer"`) || len(in.Answers) != 0 {
					r.Fatal(in)
				}
				ack(child, in)
			} else if len(child.Resolved) != 1 {
				r.Fatal("expected one native answer")
			} else {
				answeredByAgent = (<-child.Resolved).By == p
			}
			if answeredByAgent {
				r.wantSnooze(id, "forever")
			} else {
				r.wantSnooze(id, "")
			}
			if len(r.Index().Inbox) != 0 || strings.Contains(r.page(Read{Thread: id}), "forged") {
				r.Fatal(r.Index())
			}
		})
	}
}

func TestUserOnlyRequestsAndPrivateConversation(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		id, child, task := r.begin(p)
		child.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "approve", Kind: core.RequestPermission, Title: "Bash"}})
		r.quiet(parent)
		key := string(id) + "/approve"
		if !strings.Contains(r.List(p)[0].Status, "user approval") || r.Answer(r.Context(), p, key, nil) == nil {
			r.Fatal("agent approved action")
		}
		check(r.T, r.Resolve(r.Context(), key, core.Resolution{Allow: true}, nil))
		if !(<-child.Resolved).Allow {
			r.Fatal("lost user approval")
		}
		child.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{ID: "private", Kind: core.RequestQuestion, Questions: []core.Question{{ID: "password", Text: "Secret", Secret: true}}}})
		r.quiet(parent)
		key = string(id) + "/private"
		if r.Answer(r.Context(), p, key, []string{"bad"}) == nil {
			r.Fatal("agent answered secret")
		}
		check(r.T, r.Resolve(r.Context(), key, core.Resolution{}, []string{"private-example"}))
		if (<-child.Resolved).Answers["password"] != "private-example" {
			r.Fatal("altered native answer")
		}
		r.reply(id, p, task, "result")
		done(parent, "")
		ack(parent, r.input(parent))
		done(parent, "")
		done(child, "")
		r.send(User, id, "another topic")
		ack(child, r.input(child))
		req := ask(child, false)
		time.Sleep(2 * debounce)
		r.quiet(parent)
		if r.Answer(r.Context(), p, req, []string{"no", "no"}) == nil || strings.Contains(r.page(Read{Thread: id}), "private-example") {
			r.Fatal("private question disclosed")
		}
	})
}

func TestAsyncContinuesAndSurvivesUnload(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.IdleUnload = idleDelay
		p, parent, _ := r.begin(User)
		id, child, task := r.begin(p)
		key := ask(child, true)
		ack(parent, r.input(parent))
		r.reply(id, p, task, "early result")
		done(child, "continuing")
		done(parent, "")
		ack(parent, r.input(parent))
		done(parent, "")
		r.send(User, id, "more")
		ack(child, r.input(child))
		done(child, "more")
		r.after(idleDelay, id, false)
		r.restart()
		if len(r.Index().Inbox) != 1 {
			r.Fatal("lost question")
		}
		check(r.T, r.Answer(r.Context(), p, key, []string{"Remote", "works"}))
		resumed := r.ready(id)
		answer := r.input(resumed)
		if answer.Origin != core.OriginAgent || answer.Steer || !strings.Contains(answer.Text, "Remote") || !strings.Contains(answer.Text, "works") || len(resumed.Resolved) != 0 {
			r.Fatal(answer)
		}
		ack(resumed, answer)
		done(resumed, "")
		if r.field(answer.Markers[0], "state") != ledger.Settled || len(r.Index().Inbox) != 0 {
			r.Fatal(r.Index())
		}
	})
}

func TestNoStaleQuestionAfterUserAnsweredOrWithdrawal(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		_, child, _ := r.begin(p)
		check(r.T, r.Interrupt(r.Context(), p, 1))
		synctest.Wait()
		key := ask(child, false)
		check(r.T, r.Resolve(r.Context(), key, core.Resolution{}, []string{"Local", "fast"}))
		synctest.Wait()
		ask(child, false)
		child.Emit(core.Event{Kind: core.EvRequestResolved, Request: &core.Request{ID: "req/1"}})
		synctest.Wait()
		r.send(User, p, "continue")
		ack(parent, r.input(parent))
		done(parent, "")
		time.Sleep(maxDelay)
		r.quiet(parent)
		if slices.ContainsFunc(r.state.Pending, func(m Message) bool { return m.Kind == "question" }) {
			r.Fatal(r.state.Pending)
		}
	})
}

func TestOneInvitationPerRequester(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		id, child, _ := r.begin(p)
		peer, other, _ := r.begin(User)
		for _, from := range []ID{p, peer, peer} {
			_, err := r.Send(from, Send{To: id, Message: "more", NeedsReply: true, Steer: true}, "")
			check(r.T, err)
			ack(child, r.input(child))
		}
		key := ask(child, false)
		for _, s := range []*fake.Session{parent, other} {
			in := r.input(s)
			if len(in.Markers) != 1 || !strings.Contains(in.Text, key) {
				r.Fatal(in)
			}
			ack(s, in)
			r.quiet(s)
		}
		check(r.T, r.Answer(r.Context(), peer, key, []string{"Local", "yes"}))
		if (<-child.Resolved).By != peer || r.Answer(r.Context(), p, key, []string{"Local", "also"}) == nil {
			r.Fatal("lost first reply")
		}
	})
}

func TestQuestionCanWakeParentAtConcurrencyLimit(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		done(parent, "")
		var worker *fake.Session
		for range concurrency {
			_, worker, _ = r.begin(p)
		}
		extra := r.create(p)
		if r.state.Threads[extra].State != ledger.Queued {
			r.Fatal("unexpected slot")
		}
		req := ask(worker, false)
		in := r.input(parent)
		if !strings.Contains(in.Text, req) {
			r.Fatal(in)
		}
		ack(parent, in)
		check(r.T, r.Answer(r.Context(), p, req, []string{"Remote", "OK"}))
		<-worker.Resolved
		done(parent, "")
		r.quiet(parent)
		if r.state.Threads[extra].State != ledger.Queued || len(r.adapter.Opened) > 0 {
			r.Fatal("unrelated work bypassed concurrency")
		}
		done(worker, "")
		r.ready(extra)
	})
}

func TestWithdrawnQuestionReleasesQueuedParent(t *testing.T) {
	run(t, func(r *rig) {
		p, parent, _ := r.begin(User)
		done(parent, "")
		var worker *fake.Session
		for range concurrency {
			_, worker, _ = r.begin(p)
		}
		req := ask(worker, true)
		if r.state.Threads[p].State != ledger.Queued {
			r.Fatal("async question bypassed concurrency")
		}
		check(r.T, r.Resolve(r.Context(), req, core.Resolution{}, []string{"Local", "OK"}))
		r.quiet(parent)
		if r.state.Threads[p].State != ledger.Idle {
			r.Fatal("withdrawn question still queued")
		}
	})
}

func TestAsyncAnswerAndReceiptAreCommittedTogether(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		key := ask(s, true)
		saved, err := r.ResolveCommand(r.Context(), key, core.Resolution{}, []string{"Local", "fine"}, "resolve-command")
		check(r.T, err)
		if !saved {
			r.Fatal("answer committed without its receipt")
		}
		answer := r.input(s)
		ack(s, answer)
		done(s, "ok")
		r.restart()
		got, err := r.db.Command("resolve-command")
		check(r.T, err)
		if string(got) != `{"result":true}` || len(r.state.Threads[id].Requests) != 0 || len(r.state.Pending) != 0 {
			r.Fatal("retry would lose the original receipt or duplicate delivery", string(got))
		}
	})
}

func TestPrivateAsyncQuestionIsDeclined(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestQuestion, ID: "q", Async: true, Questions: []core.Question{{ID: "pin", Secret: true}}}})
		synctest.Wait()
		if len(r.Index().Inbox) != 0 || r.Resolve(r.Context(), string(id)+"/q", core.Resolution{}, []string{"private value"}) == nil {
			r.Fatal("accepted a private async question")
		}
		done(s, "ok")
		if strings.Contains(r.page(Read{Thread: id}), "private value") {
			r.Fatal("leaked answer")
		}
	})
}

func TestOpenAsyncQuestionExcludesIdleCycle(t *testing.T) {
	run(t, func(r *rig) {
		p, root, _ := r.begin(User)
		a, sa, _ := r.begin(p)
		_, err := r.Send(a, Send{To: p, Message: "wait", NeedsReply: true}, "")
		check(r.T, err)
		ask(root, true)
		done(root, "")
		ack(root, r.input(root))
		done(sa, "waiting")
		done(root, "waiting")
		time.Sleep(2 * debounce)
		r.quiet(root)
		if len(r.state.Nudges) > 0 || len(r.Index().Inbox) != 1 {
			r.Fatal(r.Index())
		}
	})
}

// Whoever has waited longest is shown first, also after a restart.
func TestRequestKeepsTheTimeItWasAsked(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		time.Sleep(time.Minute)
		asked := time.Now()
		s.Emit(core.Event{Kind: core.EvRequest, Request: &core.Request{Kind: core.RequestPermission, ID: "approve"}})
		time.Sleep(time.Minute)
		s.Emit(core.Event{Kind: core.EvMessage, Text: "still here"})
		synctest.Wait()
		inbox := r.summary(id).Inbox
		if len(inbox) != 1 || inbox[0].Request == nil || !inbox[0].Request.At.Equal(asked) {
			r.Fatal(inbox)
		}
	})
}

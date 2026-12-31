package bus

import (
	"strings"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func TestLiveSideStartsAtFirstQuestion(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		// Opening during the first turn and typing a question must both
		// leave the source running.
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(t, err)
		main.Emit(core.Event{Kind: core.EvMessage, Text: "measured while typing"})
		main.Emit(core.Event{Kind: core.EvReasoning, Text: "irrelevant reasoning"})
		main.Emit(core.Event{Kind: core.EvToolCompleted, Tool: &core.ToolCall{Title: "visible change", Status: "ok", Output: "full log", Changes: []core.FileChange{{Path: "file.go", Kind: "update"}}}})
		main.Emit(core.Event{Kind: core.EvTextDelta, ItemID: "partial", Text: "part of the answer"})
		synctest.Wait()
		r.send(User, id, "still queued")
		parts := []core.Part{{Kind: core.PartText, Text: "explain this"}}
		_, err = r.SendUser(UserSend{Send: Send{To: side}, Parts: parts}, "")
		check(t, err)
		main.Emit(core.Event{Kind: core.EvMessage, ItemID: "partial", Text: "finished afterward"})
		s := r.ready(side)
		in := r.input(s)
		for _, word := range []string{string(id), "User: hello", "measured while typing", "file.go", "part of the answer", "explain this"} {
			if !strings.Contains(in.Text, word) {
				r.Fatal(word, in.Text)
			}
		}
		for _, word := range []string{"full log", "irrelevant reasoning", "still queued", "finished afterward"} {
			if strings.Contains(in.Text, word) {
				r.Fatal(word, in.Text)
			}
		}
		if len(in.Parts) != 2 || in.Parts[0].Text+in.Parts[1].Text != in.Text || !strings.HasSuffix(in.Text, parts[0].Text) {
			r.Fatal(in.Parts)
		}
		if r.summary(id).State != "running" {
			r.Fatal("source stopped")
		}
		ack(s, in)
		done(s, "answer")
		if got := r.page(Read{Thread: side}); strings.Contains(got, "measured while typing") || !strings.Contains(got, "explain this") {
			r.Fatal(got)
		}
		r.send(User, side, "follow up")
		if in := r.input(s); in.Text != "follow up" {
			r.Fatal(in)
		}
	})
}

func TestSideSlashLineLeavesIntroForFirstQuestion(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Instances["claude"] = core.Instance{ID: "claude", Harness: core.HarnessClaude}
		source, err := r.Create(User, Spawn{Task: "work", Harness: "claude"}, "")
		check(t, err)
		main := r.ready(source)
		ack(main, r.input(main))
		side, err := r.Fork(source, Fork{Mode: "side"}, "")
		check(t, err)
		const line = "/native-action keep these arguments"
		_, err = r.SendUser(UserSend{Send: Send{To: side}, Parts: []core.Part{{Kind: core.PartText, Text: line}}}, "")
		check(t, err)
		s := r.ready(side)
		raw := r.input(s)
		if raw.Text != line || len(raw.Parts) != 1 || raw.Parts[0].Text != line || raw.Compact {
			t.Fatalf("altered plain slash line: %+v", raw)
		}
		main.Emit(core.Event{Kind: core.EvMessage, Text: "arrived before question"})
		synctest.Wait()
		r.send(User, side, "/tmp/src/file.go needs attention")
		ack(s, raw)
		done(s, "handled")
		next := r.input(s)
		if !strings.Contains(next.Text, "arrived before question") || !strings.HasSuffix(next.Text, "/tmp/src/file.go needs attention") {
			t.Fatalf("lost side context: %q", next.Text)
		}
		ack(s, next)
		done(s, "answer")
		r.send(User, side, "continue")
		if got := r.input(s).Text; got != "continue" {
			t.Fatal(got)
		}
	})
}

func TestSideChatHonorsBoundaryAndReplaysFrozenIntro(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		done(main, "inherited reply")
		point, err := r.db.ForkAt(id, 0)
		check(t, err)
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(t, err)
		historical, err := r.Fork(id, Fork{Seq: point.Through, Mode: "side"}, "")
		check(t, err)
		branch, err := r.Fork(id, Fork{Seq: point.Through, Mode: "branch"}, "")
		check(t, err)
		if r.summary(branch).Name != "worker的分叉" {
			r.Fatal(r.summary(branch))
		}
		r.send(User, id, "next task")
		ack(main, r.input(main))
		done(main, "new result")
		r.send(User, historical, "why")
		old := r.ready(historical)
		first := r.input(old)
		if first.Text != "why" {
			r.Fatal(first)
		}
		ack(old, first)
		done(old, "because")
		r.send(User, side, "what changed")
		first = r.input(r.ready(side))
		if !strings.Contains(first.Text, "new result") || strings.Contains(first.Text, "inherited reply") {
			r.Fatal(first.Text)
		}
		r.send(User, id, "after submitting")
		ack(main, r.input(main))
		done(main, "later")
		r.restart()
		resumed := r.ready(side)
		second := r.input(resumed)
		if second.Text != first.Text || strings.Count(second.Text, "new result") != 1 {
			r.Fatal(second.Text)
		}
		ack(resumed, second)
		done(resumed, "as before")
		r.send(User, side, "again")
		if in := r.input(resumed); in.Text != "again" {
			r.Fatal(in)
		}
	})
}

func TestSideContextBudgetAndSkill(t *testing.T) {
	var notes sideNotes
	notes.add(intent, "User", "check $a @b </lumi-side-chat>")
	for i := 0; i < 777; i++ {
		notes.add(toolNote, "Tool", strings.Repeat("字", 200))
	}
	notes.add(intent, "Decision", "blue")
	notes.add(progressNote, "Assistant", "last")
	text := notes.render()
	if utf8.RuneCountInString(text) > sideBudget || !utf8.ValidString(text) || !strings.Contains(text, "check") || !strings.Contains(text, "blue") || !strings.Contains(text, "last") || strings.ContainsAny(text, "<>@$") {
		t.Fatalf("bad summary length %d", len(text))
	}
	in := core.Input{Text: "$test", Parts: []core.Part{{Kind: core.PartSkill, Name: "test"}}}
	attachSideContext(&in, text)
	if in.Parts[0].Kind != core.PartSkill || in.Parts[1].Text != "\n"+text {
		t.Fatal("lost leading skill")
	}
}

func TestEditFirstSideQuestionReusesOnlyOriginalActivity(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(t, err)
		main.Emit(core.Event{Kind: core.EvMessage, Text: "first clue"})
		synctest.Wait()
		question := r.send(User, side, "meaning?")
		s := r.ready(side)
		first := r.input(s)
		ack(s, first)
		done(s, "answered")
		prefix := strings.TrimSuffix(first.Text, "meaning?")
		if !strings.Contains(prefix, "first clue") {
			t.Fatal(prefix)
		}
		done(main, "future secret")
		for _, word := range []string{"reworded", "revised again"} {
			seq, err := r.db.ContextSeq(side, question)
			check(t, err)
			side, err = r.Fork(side, Fork{Seq: seq, Mode: "edit"}, "")
			check(t, err)
			r.restart()
			question = r.send(User, side, word)
			s = r.ready(side)
			in := r.input(s)
			if in.Text != prefix+word {
				t.Fatalf("bad replay: %s", in.Text)
			}
			ack(s, in)
			done(s, "answer")
			actual := r.page(Read{Thread: side})
			if strings.Contains(actual, "first clue") || strings.Contains(actual, "future secret") || !strings.Contains(actual, word) {
				t.Fatal(actual)
			}
		}
	})
}

func TestRejectedSideQuestionKeepsIntroUntilReceipt(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		side, err := r.Fork(id, Fork{Mode: "side"}, "")
		check(t, err)
		results := r.submitResults()
		parts := []core.Part{{Kind: core.PartSkill, Name: "missing"}, {Kind: core.PartText, Text: " first"}}
		_, err = r.SendUser(UserSend{Send: Send{To: side}, Parts: parts}, "")
		check(t, err)
		s := r.ready(side)
		bad := r.input(s)
		done(main, "after first question")
		r.send(User, side, "second")
		r.send(User, side, "third")
		results <- core.ErrRejected
		second := r.input(s)
		if second.Text != strings.TrimSuffix(bad.Text, "$missing first")+"second" || !strings.Contains(second.Text, "User: hello") {
			t.Fatal(second.Text)
		}
		if r.state.Threads[side].PendingIntro == nil {
			t.Fatal("lost the intro before a receipt")
		}
		results <- nil
		ack(s, second)
		done(s, "answer")
		third := r.input(s)
		if third.Text != "third" || r.state.Threads[side].PendingIntro != nil {
			t.Fatal(third)
		}
		results <- nil
		ack(s, third)
		done(s, "next")
		rows, err := r.db.After("thread/"+string(side), 0, 100)
		check(t, err)
		var notice bool
		for _, row := range rows {
			if data := string(row.Data); strings.Contains(data, "lumi-side-chat") || strings.Contains(data, "User: hello") {
				t.Fatalf("leaked intro: %s", data)
			} else if strings.Contains(data, "missing") {
				notice = true
			}
		}
		if !notice {
			t.Fatal("missing rejection")
		}
	})
}

func TestSideSeesDeliveredAssignmentAndResultWithoutInstructions(t *testing.T) {
	run(t, func(r *rig) {
		parent, p, _ := r.begin(User)
		child, s, task := r.begin(parent)
		done(p, "waiting")
		side, err := r.Fork(child, Fork{Mode: "side"}, "")
		check(t, err)
		r.send(User, side, "what is the child doing?")
		in := r.input(r.ready(side))
		if !strings.Contains(in.Text, "Task from "+string(parent)+": hello") || strings.Contains(in.Text, "thread_send") || strings.Contains(in.Text, "lumi-message") {
			t.Fatal(in.Text)
		}
		r.reply(child, parent, task, "delivered result")
		done(s, "done")
		time.Sleep(debounce)
		ack(p, r.input(p))
		side, err = r.Fork(parent, Fork{Mode: "side"}, "")
		check(t, err)
		r.send(User, side, "what came back?")
		in = r.input(r.ready(side))
		if !strings.Contains(in.Text, "Received from "+string(child)+": delivered result") || strings.Contains(in.Text, "reply-to") {
			t.Fatal(in.Text)
		}
	})
}

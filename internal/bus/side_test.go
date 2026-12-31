package bus

import (
	"strings"
	"testing"
	"testing/synctest"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func TestLiveSideStartsAtFirstQuestion(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		// Opening during the first turn and typing a question must both
		// leave the source running.
		side, err := r.Fork(id, 0, "side", "")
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

func TestSideChatHonorsBoundaryAndReplaysFrozenIntro(t *testing.T) {
	run(t, func(r *rig) {
		id, main, _ := r.begin(User)
		done(main, "inherited reply")
		point, err := r.db.ForkAt(id, 0)
		check(t, err)
		side, err := r.Fork(id, 0, "side", "")
		check(t, err)
		historical, err := r.Fork(id, point.Through, "side", "")
		check(t, err)
		branch, err := r.Fork(id, point.Through, "branch", "")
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

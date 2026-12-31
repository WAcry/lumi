package bus

import (
	"context"
	"strings"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"github.com/WAcry/lumi/internal/core"
)

func TestGeneratedTitle(t *testing.T) {
	run(t, func(r *rig) {
		var prompts []string
		release := make(chan struct{})
		r.cfg.Title = func(ctx context.Context, inst core.Instance, cwd, text string) string {
			prompts = append(prompts, text)
			select {
			case <-release:
				return "“修正报表时区”"
			case <-ctx.Done():
				return ""
			}
		}
		text := "请帮我整理报表\n" + strings.Repeat("时区", 1350)
		id, err := r.Create(User, Spawn{Task: text}, "")
		check(t, err)
		first := r.ready(id)
		in := r.input(first)
		if in.Text != text || r.summary(id).Name != "请帮我整理报表" {
			t.Fatal("title request blocked or changed the initial message")
		}
		ack(first, in)
		done(first, "result")
		activity := r.summary(id).Activity
		time.Sleep(time.Second)
		close(release)
		synctest.Wait()
		if got := r.summary(id); got.Name != "修正报表时区" || got.Activity != activity {
			t.Fatal(got)
		}
		r.send(User, id, text)
		synctest.Wait()
		if len(prompts) != 1 || utf8.RuneCountInString(prompts[0]) != 2000 {
			t.Fatal("expected a single bounded request")
		}
		r.restart()
		if r.summary(id).Name != "修正报表时区" {
			t.Fatal("automatic title not durable")
		}
	})
}

func TestTitleFollowsInstanceAcrossChanges(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Title = func(_ context.Context, inst core.Instance, _, _ string) string {
			return inst.NamingModel()
		}
		for _, tc := range []struct{ defaults, pinned, want string }{
			{"original", "", "original"},
			{"new", "", "new"},
			{"new", "dedicated", "dedicated"},
			{"latest", "dedicated", "dedicated"},
			{"latest", "", "latest"},
		} {
			inst := r.cfg.Instances["fake"]
			inst.Defaults.Model, inst.TitleModel = tc.defaults, tc.pinned
			r.cfg.Instances["fake"] = inst
			id, err := r.Create(User, Spawn{Task: "first line\nmore details", Model: "one-off"}, "")
			check(t, err)
			s := r.ready(id)
			in := r.input(s)
			ack(s, in)
			done(s, "done")
			synctest.Wait()
			if got := r.summary(id).Name; got != tc.want || in.Settings.Model != "one-off" {
				t.Fatalf("defaults=%q pinned=%q: title %q, conversation %q", tc.defaults, tc.pinned, got, in.Settings.Model)
			}
		}
	})
}

func TestTitleKeepsManualChoiceAndRespectsScope(t *testing.T) {
	run(t, func(r *rig) {
		var calls int
		release := make(chan struct{})
		r.cfg.Title = func(ctx context.Context, inst core.Instance, cwd, text string) string {
			calls++
			select {
			case <-release:
				return "late title"
			case <-ctx.Done():
				return ""
			}
		}
		long := "A long question about avoiding a stale title while the user is editing"
		newThread := func(from ID, name, task string) ID {
			id, err := r.Create(from, Spawn{Name: name, Task: task}, "")
			check(t, err)
			return id
		}
		id := newThread(User, "", long)
		check(t, r.Rename(id, r.summary(id).Name, "")) // Explicitly keeping the fallback is still a choice.
		short := newThread(User, "", "短问题")
		named := newThread(User, "chosen", long)
		child := newThread(id, "由父线程指定", long)
		newThread(id, "", long)
		inst := r.cfg.Instances["fake"]
		inst.FirstLineTitle = true
		r.cfg.Instances["fake"] = inst
		optedOut := newThread(User, "", long)
		inst.FirstLineTitle = false
		r.cfg.Instances["fake"] = inst
		close(release)
		synctest.Wait()
		if calls != 1 {
			t.Fatal("unnecessary calls", calls)
		}
		for key, want := range map[ID]string{id: shorten(long, 56), short: "短问题", named: "chosen", child: "由父线程指定", optedOut: shorten(long, 56)} {
			if got := r.summary(key).Name; got != want {
				t.Errorf("%s: got %s want %s", key, got, want)
			}
		}
	})
}

func TestTitleUsesOnlyPlainText(t *testing.T) {
	m := Message{Text: "rendered instructions", SideContext: "other conversation", Parts: []core.Part{
		{Kind: core.PartSkill, Name: "test"}, {Kind: core.PartText, Text: "Check"},
		{Kind: core.PartFile, Path: "personal.txt"}, {Kind: core.PartText, Text: "permissions"},
	}}
	if got := titleText(m); got != "Check permissions" {
		t.Fatal(got)
	}
}

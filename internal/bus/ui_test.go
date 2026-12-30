package bus

import (
	"context"
	"encoding/json"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestPartsAndSettingsSurviveRedelivery(t *testing.T) {
	run(t, func(r *rig) {
		other, peer, _ := r.begin(User, "")
		done(peer, "")
		file := filepath.Join(filepath.Dir(r.path), "a b.go")
		parts := []core.Part{
			{Kind: core.PartText, Text: " \n"},
			{Kind: core.PartSkill, Name: "review", Path: "original/SKILL.md"},
			{Kind: core.PartText, Text: " check "},
			{Kind: core.PartFile, Path: file},
			{Kind: core.PartText, Text: " via "},
			{Kind: core.PartTool, Server: "demo", Name: "lookup"},
			{Kind: core.PartThread, ID: string(other)},
		}
		text := " \n$review check \"" + file + "\" via demo/lookup" + string(other)
		initial := core.Settings{Model: "first", Effort: "high", Permission: core.PermissionEdits}
		id, err := r.CreateUser(UserSpawn{Spawn: Spawn{Model: initial.Model, Effort: initial.Effort}, Permission: initial.Permission, Parts: parts}, "")
		check(r.T, err)
		s := r.ready(id)
		in := r.input(s)
		if !slices.Equal(in.Parts, parts) || in.Text != text || in.Settings != initial || s.Spec.Settings != initial {
			r.Fatal(in, s.Spec.Settings)
		}
		if can(r.state, id, other) {
			r.Fatal("granted before confirmation")
		}
		next := core.Settings{Model: "second", Effort: "", Permission: core.PermissionAsk}
		check(r.T, r.Configure(id, SettingsPatch{&next.Model, &next.Effort, &next.Permission}, ""))
		r.restart()
		resumed := r.ready(id)
		again := r.input(resumed)
		in.Settings = next
		if resumed.Spec.Settings != next || !reflect.DeepEqual(in, again) {
			r.Fatal("wrong redelivery", again)
		}
		ack(resumed, again)
		if !can(r.state, id, other) {
			r.Fatal("missing thread chip grant")
		}
		seq, err := r.db.ContextSeq(id, again.Markers[0])
		check(r.T, err)
		var raw []byte
		check(r.T, r.db.QueryRow("SELECT data FROM events WHERE topic=? AND seq=?", "thread/"+string(id), seq).Scan(&raw))
		var e core.Event
		check(r.T, json.Unmarshal(raw, &e))
		if e.Kind != core.EvInput || !slices.Equal(e.Parts, parts) || e.Text != text {
			r.Fatal(e)
		}
		done(resumed, "ok")
		if r.field(again.Markers[0], "body") != text {
			r.Fatal("wrong ledger body")
		}
	})
}

func TestPartsValidationAndSend(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		done(s, "ok")
		skill := core.Part{Kind: core.PartSkill, Name: "review"}
		command := core.Part{Kind: core.PartCommand, Name: "compact"}
		for _, parts := range [][]core.Part{
			{}, {skill, command}, {command, skill}, {{Kind: core.PartText, Text: "hello"}, command},
			{{Kind: core.PartThread, ID: string(core.NewThreadID())}},
			{{Kind: core.PartFile, Path: "relative"}},
			{{Kind: core.PartDirectory, Path: "relative"}},
			{{Kind: core.PartImage, Path: r.path}},
			{{Kind: core.PartTool, Name: "missing server"}},
			{{Kind: "invalid"}}, {{Kind: core.PartText, Text: strings.Repeat("a", MaxMessage+1)}},
		} {
			if _, err := r.SendUser(UserSend{Send: Send{To: id}, Parts: parts}, ""); err == nil {
				r.Fatal("accepted invalid parts")
			}
		}
		if _, err := r.CreateUser(UserSpawn{Spawn: Spawn{Task: "both"}, Parts: []core.Part{skill}}, ""); err == nil {
			r.Fatal("task and parts")
		}
		if _, err := r.Bus.send(id, UserSend{Send: Send{To: id}, Parts: []core.Part{skill}}, ""); err == nil {
			r.Fatal("agent sent parts")
		}
		parts := []core.Part{command, {Kind: core.PartText, Text: " now"}}
		_, err := r.SendUser(UserSend{Send: Send{To: id}, Parts: parts}, "")
		check(r.T, err)
		in := r.input(s)
		if !slices.Equal(in.Parts, parts) || in.Text != "/compact now" {
			r.Fatal(in)
		}
	})
}

func TestEffectiveSettingsAndSidebar(t *testing.T) {
	run(t, func(r *rig) {
		id := r.create(User, "")
		s := <-r.adapter.Opened
		actual := core.Settings{Model: "default", Effort: "low", Permission: core.PermissionAsk}
		s.Emit(core.Event{Kind: core.EvReady, Settings: &actual})
		in := r.input(s)
		if summary := r.Index().Threads[0]; summary.Model != actual.Model || summary.Effective != actual || summary.Settings != (core.Settings{}) {
			r.Fatal(summary)
		}
		model := "selected"
		bad := core.Permission("unsupported")
		if err := r.Configure(id, SettingsPatch{Model: &model, Permission: &bad}, ""); err == nil || r.Index().Threads[0].Settings.Model != "" {
			r.Fatal("invalid settings accepted")
		}
		check(r.T, r.Configure(id, SettingsPatch{Model: &model}, ""))
		effort := "high"
		check(r.T, r.Configure(id, SettingsPatch{Effort: &effort}, ""))
		ack(s, in)
		r.send(User, id, "next")
		done(s, "done")
		in = r.input(s)
		if in.Settings != (core.Settings{Model: model, Effort: effort}) {
			r.Fatal(in.Settings)
		}
		timestamp := time.Now().UTC().Add(time.Second)
		applied := core.Settings{Model: "canonical", Effort: effort}
		s.Emit(core.Event{Kind: core.EvTurnStarted, Settings: &applied, At: timestamp})
		synctest.Wait()
		summary := r.Index().Threads[0]
		if !summary.Activity.Equal(timestamp) || summary.Settings != in.Settings || summary.Effective != applied || summary.Model != "canonical" {
			r.Fatal(summary)
		}
		s.Emit(core.Event{Kind: core.EvInput, Markers: in.Markers, Origin: core.OriginUser})
		done(s, "")
		check(r.T, r.Pin(id, true, 3, ""))
		check(r.T, r.Rename(id, "renamed", ""))
		check(r.T, r.Archive(id, true, ""))
		r.restart()
		summary = r.Index().Threads[0]
		if !summary.Archived || !summary.Pinned || summary.Order != 3 || summary.Name != "renamed" || summary.Instance != "fake" || summary.Effective != applied || summary.Settings != in.Settings {
			r.Fatal(summary)
		}
	})
}

func TestArchiveTree(t *testing.T) {
	run(t, func(r *rig) {
		root, parent, _ := r.begin(User, "")
		child, session, _ := r.begin(root, "")
		done(session, "result")
		done(parent, "")
		ack(parent, r.input(parent))
		done(parent, "")
		archive := func(days int) error {
			check(r.T, r.Reconfigure(func(cfg *Config, _ map[string]int) error {
				cfg.ArchiveAfterDays = days
				return nil
			}))
			return r.AutoArchive()
		}
		time.Sleep(7 * 24 * time.Hour)
		check(r.T, archive(7))
		if r.state.Threads[root].Archived {
			r.Fatal("archived at boundary")
		}
		time.Sleep(time.Second)
		check(r.T, archive(0))
		if r.state.Threads[root].Archived {
			r.Fatal("disabled")
		}
		for _, id := range []ID{root, child} {
			check(r.T, r.Pin(id, true, 0, ""))
			check(r.T, archive(7))
			if r.state.Threads[root].Archived || r.state.Threads[child].Archived {
				r.Fatal("archived pinned tree")
			}
			check(r.T, r.Pin(id, false, 0, ""))
		}
		check(r.T, archive(7))
		if !r.state.Threads[root].Archived || !r.state.Threads[child].Archived {
			r.Fatal("tree still visible", r.Index())
		}
		session.Emit(core.Event{Kind: core.EvNotice, Text: "activity"})
		synctest.Wait()
		check(r.T, archive(7))
		if r.state.Threads[child].Archived || r.state.Threads[root].Archived {
			r.Fatal("activity did not reveal tree")
		}
		check(r.T, r.Archive(root, true, ""))
		r.send(User, child, "new")
		if r.state.Threads[child].Archived || r.state.Threads[root].Archived {
			r.Fatal("message did not reveal tree")
		}
	})
}

func TestResolutionHistory(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User, "")
		qs := []core.Request{
			{ID: "allow", Kind: core.RequestPermission},
			{ID: "deny", Kind: core.RequestPermission},
			{ID: "ask", Kind: core.RequestQuestion, Questions: []core.Question{{ID: "where"}, {ID: "when"}}},
			{ID: "native", Kind: core.RequestPermission},
		}
		want := []*core.Resolution{
			{Allow: true},
			{Message: "do not overwrite"},
			{Answers: map[string]string{"where": "here", "when": "now"}},
			nil,
		}
		for i, q := range qs {
			s.Emit(core.Event{Kind: core.EvRequest, Request: &q})
			synctest.Wait()
			if want[i] == nil {
				s.Emit(core.Event{Kind: core.EvRequestResolved, Request: &q})
			} else {
				answer := *want[i]
				var ordered []string
				if q.Kind == core.RequestQuestion {
					answer.Answers = nil
					ordered = []string{"here", "now"}
				}
				check(r.T, r.Resolve(r.Context(), string(id)+"/"+q.ID, answer, ordered))
				if sent := <-s.Resolved; !reflect.DeepEqual(&sent, want[i]) {
					r.Fatal(sent)
				}
			}
			synctest.Wait()
		}
		done(s, "")
		r.restart()
		records, err := r.db.After("thread/"+string(id), 0, 100)
		check(r.T, err)
		var got []*core.Resolution
		for _, record := range records {
			var e core.Event
			check(r.T, json.Unmarshal(record.Data, &e))
			if e.Kind == core.EvRequestResolved {
				if e.Request.ID != qs[len(got)].ID {
					r.Fatal(e.Request)
				}
				got = append(got, e.Resolution)
			}
		}
		if !reflect.DeepEqual(got, want) {
			r.Fatalf("resolutions %s", ledger.JSON(got))
		}
	})
}

type delayedTrust struct{ *fake.Session }

func (s delayedTrust) Resolve(context.Context, string, core.Resolution) error { return nil }

func TestTrustApprovalBeforeReady(t *testing.T) {
	run(t, func(r *rig) {
		r.cfg.Open = func(ctx context.Context, t Thread) (core.Session, func(), error) {
			s, err := r.adapter.Open(ctx, core.SessionSpec{Thread: t.ID})
			return delayedTrust{s.(*fake.Session)}, nil, err
		}
		id := r.create(User, "")
		s := <-r.adapter.Opened
		q := &core.Request{Kind: core.RequestTrust, ID: "trust"}
		s.Emit(core.Event{Kind: core.EvRequest, Request: q})
		synctest.Wait()
		check(r.T, r.Resolve(r.Context(), string(id)+"/trust", core.Resolution{Allow: true}, nil))
		if len(r.Index().Inbox) != 0 {
			r.Fatal("trust still visible")
		}
		r.quiet(s)
		s.Emit(core.Event{Kind: core.EvRequestResolved, Request: q})
		s.Emit(core.Event{Kind: core.EvReady})
		r.input(s)
	})
}

func TestBusyClaudeAttachmentsWait(t *testing.T) {
	for _, kind := range []core.PartKind{core.PartFile, core.PartDirectory, core.PartImage} {
		msg := Message{From: User, To: "test", State: ledger.Stored, Urgent: true, Parts: []core.Part{{Kind: kind}}}
		c := change{State: ledger.State{Pending: []Message{msg}}}
		thread := Thread{ID: "test", Harness: core.HarnessClaude, State: ledger.Running}
		if batch, _ := c.batch(thread); len(batch) != 0 {
			t.Fatal("steered", kind)
		}
		thread.State = ledger.Idle
		if batch, _ := c.batch(thread); len(batch) != 1 {
			t.Fatal("lost", kind)
		}
	}
}

package bus

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestPartsAndSettingsSurviveRedelivery(t *testing.T) {
	run(t, func(r *rig) {
		other, peer, _ := r.begin(User)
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
		sent := time.Now()
		id, err := r.CreateUser(UserSpawn{Spawn: Spawn{Model: initial.Model, Effort: initial.Effort}, Permission: initial.Permission, Parts: parts}, "")
		check(r.T, err)
		s := r.ready(id)
		in := r.input(s)
		if !slices.Equal(in.Parts, parts) || in.Text != text || in.Settings != initial || s.Spec.Settings != initial {
			r.Fatal(in, s.Spec.Settings)
		}
		if slices.Contains(r.state.Threads[id].Contacts, other) {
			r.Fatal("listed before confirmation")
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
		time.Sleep(18 * time.Second)
		ack(resumed, again)
		if !slices.Contains(r.state.Threads[id].Contacts, other) {
			r.Fatal("missing thread chip contact")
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
		if !e.SentAt.Equal(sent) || !e.At.After(e.SentAt) {
			r.Fatalf("sent at %v, delivered at %v, want original time %v", e.SentAt, e.At, sent)
		}
		done(resumed, "ok")
		if r.field(again.Markers[0], "body") != text {
			r.Fatal("wrong ledger body")
		}
	})
}

func TestPartsValidationAndSend(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		done(s, "ok")
		skill := core.Part{Kind: core.PartSkill, Name: "review"}
		command := core.Part{Kind: "command", Name: "compact"}
		for _, parts := range [][]core.Part{
			{}, {command}, {skill, skill}, {{Kind: core.PartText, Text: "hello"}, skill},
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
		parts := []core.Part{skill, {Kind: core.PartText, Text: " now"}}
		_, err := r.SendUser(UserSend{Send: Send{To: id}, Parts: parts}, "")
		check(r.T, err)
		in := r.input(s)
		if !slices.Equal(in.Parts, parts) || in.Text != "$review now" {
			r.Fatal(in)
		}
	})
}

func TestEffectiveSettingsAndSidebar(t *testing.T) {
	run(t, func(r *rig) {
		id := r.create(User)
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
		check(r.T, failure(r.Pin(id, true, 3, nil, "")))
		check(r.T, r.Rename(id, "renamed", ""))
		check(r.T, failure(r.Archive(id, true, nil, "")))
		r.restart()
		summary = r.Index().Threads[0]
		if !summary.Archived || !summary.Pinned || summary.Order != 3 || summary.Name != "renamed" || summary.Instance != "fake" || summary.Effective != applied || summary.Settings != in.Settings {
			r.Fatal(summary)
		}
	})
}

func TestAutoArchiveKeepsUnsentWork(t *testing.T) {
	for _, finish := range []string{"send", "manual archive"} {
		t.Run(finish, func(t *testing.T) {
			run(t, func(r *rig) {
				root, parent, _ := r.begin(User)
				child, session, task := r.begin(root)
				r.reply(child, root, task, "result")
				done(session, "result")
				done(parent, "")
				ack(parent, r.input(parent))
				done(parent, "")
				other, idle, _ := r.begin(User)
				done(idle, "unrelated")
				for _, device := range []string{"A", "B"} {
					_, err := r.db.PutDraft(device, child, device, ledger.Draft{
						Parts: ledger.JSON([]core.Part{{Kind: core.PartText, Text: "follow up"}}),
					})
					check(r.T, err)
				}
				r.restart()
				r.cfg.ArchiveAfterDays = 7
				time.Sleep(8 * 24 * time.Hour)
				clearDraft := func(device string) {
					_, err := r.db.PutDraft("clear-"+device, child, device, ledger.Draft{Version: device, Parts: ledger.JSON([]core.Part{})})
					check(r.T, err)
				}
				clearDraft("A")
				check(r.T, r.AutoArchive())
				if r.summary(root).Archived || r.summary(child).Archived || !r.summary(other).Archived {
					r.Fatal("only the tree with a remaining draft should stay visible")
				}
				if finish == "send" {
					clearDraft("B")
				} else {
					check(r.T, failure(r.Archive(child, true, nil, "")))
					got, err := r.db.Draft(child, "B")
					check(r.T, err)
					if got.Version != "B" {
						r.Fatal("manual archive discarded draft", got)
					}
				}
				check(r.T, r.AutoArchive())
				if !r.summary(root).Archived || !r.summary(child).Archived {
					r.Fatal("a cleared or deliberately archived draft kept other work active")
				}
			})
		})
	}
}

func TestArchiveTree(t *testing.T) {
	run(t, func(r *rig) {
		root, parent, _ := r.begin(User)
		child, session, task := r.begin(root)
		r.reply(child, root, task, "result")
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
			r.SetViews(nil, []ID{id})
			check(r.T, archive(7))
			if r.state.Threads[root].Archived || r.state.Threads[child].Archived {
				r.Fatal("archived open tree")
			}
			r.SetViews([]ID{id}, nil)
			check(r.T, failure(r.Pin(id, true, 0, nil, "")))
			check(r.T, archive(7))
			if r.state.Threads[root].Archived || r.state.Threads[child].Archived {
				r.Fatal("archived pinned tree")
			}
			check(r.T, failure(r.Pin(id, false, 0, nil, "")))
		}
		check(r.T, archive(7))
		if !r.state.Threads[root].Archived || !r.state.Threads[child].Archived {
			r.Fatal("tree still visible", r.Index())
		}
		check(r.T, failure(r.Pin(child, true, 9, nil, "")))
		if item := r.state.Threads[child]; !item.Pinned || item.Archived || !r.state.Threads[root].Archived {
			r.Fatal("pin should reveal only the archived child", r.Index())
		}
		check(r.T, failure(r.Pin(child, false, 0, nil, "")))
		check(r.T, failure(r.Archive(child, true, nil, "")))
		session.Emit(core.Event{Kind: core.EvNotice, Text: "activity"})
		synctest.Wait()
		check(r.T, archive(7))
		if r.state.Threads[child].Archived || r.state.Threads[root].Archived {
			r.Fatal("activity did not reveal tree")
		}
		check(r.T, failure(r.Archive(root, true, nil, "")))
		r.send(User, child, "new")
		if r.state.Threads[child].Archived || r.state.Threads[root].Archived {
			r.Fatal("message did not reveal tree")
		}
	})
}

func TestResolutionHistory(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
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

func TestSteerAttachments(t *testing.T) {
	for _, kind := range []core.PartKind{core.PartFile, core.PartDirectory, core.PartImage} {
		msg := Message{From: User, To: "test", State: ledger.Stored, Steer: true, TargetTurn: 1, Parts: []core.Part{{Kind: kind}}}
		c := change{State: ledger.State{Pending: []Message{msg}}}
		thread := Thread{ID: "test", Harness: core.HarnessClaude, State: ledger.Running, Turn: 1}
		if batch, _ := c.batch(thread); len(batch) != 1 || !c.input(thread, batch).Steer {
			t.Fatal("did not steer attachment", kind)
		}
		msg.Steer = false
		c.Pending[0] = msg
		if batch, _ := c.batch(thread); len(batch) != 0 {
			t.Fatal("steered queued attachment", kind)
		}
		thread.State = ledger.Idle
		if batch, _ := c.batch(thread); len(batch) != 1 || c.input(thread, batch).Steer {
			t.Fatal("did not send idle attachment normally", kind)
		}
	}
}

func TestSpawnInheritsPermissions(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		selected, effective, want core.Permission
	}{
		{"explicit ask", core.PermissionAsk, core.PermissionAsk, core.PermissionAsk},
		{"parent default", "", core.PermissionEdits, core.PermissionEdits},
		{"unknown default", "", "", core.PermissionAsk},
		{"custom parent policy", "", "custom", core.PermissionAsk},
		{"full", core.PermissionFull, core.PermissionFull, core.PermissionFull},
		{"auto", core.PermissionAuto, core.PermissionAuto, core.PermissionAuto},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run(t, func(r *rig) {
				r.cfg.Instances["codex"] = core.Instance{ID: "codex", Harness: core.HarnessCodex}
				r.cfg.Instances["claude"] = core.Instance{ID: "claude", Harness: core.HarnessClaude, Defaults: core.Settings{Permission: core.PermissionFull}}
				p, err := r.CreateUser(UserSpawn{Spawn: Spawn{Harness: "codex", Task: "parent"}, Permission: tc.selected}, "")
				check(r.T, err)
				parent := r.ready(p)
				ack(parent, r.input(parent))
				parent.Emit(core.Event{Kind: core.EvReady, Settings: &core.Settings{Permission: tc.effective}})
				synctest.Wait()
				if tc.selected == core.PermissionAsk {
					parent.Emit(core.Event{Kind: core.EvSettings, Settings: &core.Settings{Permission: core.PermissionFull}})
					synctest.Wait()
					if got := r.state.Threads[p]; got.Permission != tc.selected || got.Effective.Permission != core.PermissionFull {
						r.Fatal("native update changed the explicit permission", got)
					}
				}
				spawn := func(from ID, instance string, want core.Permission) ID {
					r.Helper()
					id, err := r.Create(from, Spawn{Task: "child", Harness: instance}, "")
					check(r.T, err)
					s := r.ready(id)
					time.Sleep(debounce)
					in := r.input(s)
					ack(s, in)
					if s.Spec.Settings.Permission != want || in.Settings.Permission != want {
						r.Fatalf("opened with %q, submitted with %q, want %q", s.Spec.Settings.Permission, in.Settings.Permission, want)
					}
					return id
				}
				child := spawn(p, "claude", tc.want)
				grandchild := spawn(child, "codex", tc.want)
				other := core.PermissionAsk
				if tc.want == other {
					other = core.PermissionEdits
				}
				check(r.T, r.Configure(child, SettingsPatch{Permission: &other}, ""))
				spawn(child, "", other)
				if r.state.Threads[grandchild].Permission != tc.want || r.state.Threads[p].Permission != tc.selected {
					r.Fatal("editing one child changed existing threads")
				}
			})
		})
	}
}

func TestInstanceDefaultsOnlyApplyToNewThreads(t *testing.T) {
	run(t, func(r *rig) {
		cfg := r.cfg.Instances["fake"]
		cfg.Defaults = core.Settings{Model: "preferred", Effort: "medium", Permission: core.PermissionEdits}
		cfg.DisabledModels = []string{"unavailable"}
		r.cfg.Instances["fake"] = cfg
		if _, err := r.Create(User, Spawn{Task: "x", Model: "unavailable"}, ""); err == nil {
			r.Fatal("accepted disabled model")
		}
		id, s, in := r.begin(User)
		if s.Spec.Settings != cfg.Defaults || in.Settings != cfg.Defaults {
			r.Fatal(s.Spec.Settings, in.Settings)
		}
		done(s, "first")
		disabled := "unavailable"
		if err := r.Configure(id, SettingsPatch{Model: &disabled}, ""); err == nil {
			r.Fatal("switched to disabled model")
		}
		other, err := r.CreateUser(UserSpawn{Spawn: Spawn{Model: "other", Task: "question"}, Permission: core.PermissionAsk}, "")
		check(t, err)
		if got := r.ready(other).Spec.Settings; got.Model != "other" || got.Effort != "" || got.Permission != core.PermissionAsk {
			r.Fatal(got)
		}
		cfg.Defaults.Permission = core.PermissionFull
		r.cfg.Instances["fake"] = cfg
		r.send(User, id, "continue")
		if got := r.input(s); got.Settings != in.Settings {
			r.Fatal("changed an existing thread", got.Settings)
		}
	})
}

func TestAliasesAndEffortAcrossInstanceChoices(t *testing.T) {
	run(t, func(r *rig) {
		cfg := r.cfg.Instances["fake"]
		cfg.Harness = core.HarnessClaude
		cfg.Defaults = core.Settings{Model: "sonnet", Effort: "medium"}
		cfg.DisabledModels = []string{"claude-opus-5-5", "opus"}
		r.cfg.Instances["fake"] = cfg
		id, _, _ := r.begin(User)
		for _, model := range []string{"opus", "OPUS", "claude-opus-5-5"} {
			if _, err := r.Create(id, Spawn{Model: model, Task: "question"}, ""); err == nil {
				r.Fatal("delegated to disabled model", model)
			}
			if err := r.Configure(id, SettingsPatch{Model: &model}, ""); err == nil {
				r.Fatal("switched to disabled model", model)
			}
		}
		for _, model := range []string{"", "default"} {
			other := "haiku"
			check(t, r.Configure(id, SettingsPatch{Model: &other}, ""))
			if got := r.summary(id).Settings; got.Model != other || got.Effort != "" {
				r.Fatal("carried the old effort to another model", got)
			}
			check(t, r.Configure(id, SettingsPatch{Model: &model}, ""))
			if got := r.summary(id).Settings; got != cfg.Defaults {
				r.Fatal("reset ignored the enabled default", got)
			}
		}
		cfg.Defaults = core.Settings{Effort: "high"}
		cfg.DisabledModels = nil
		if cfg.NewSettings(core.Settings{Model: "other"}).Effort != "" || cfg.NewSettings(core.Settings{}).Effort != "high" {
			r.Fatal("an effort-only preference belongs to the native default")
		}
	})
}

func TestReplyTimeMatchesTheVisibleAssistantMessage(t *testing.T) {
	run(t, func(r *rig) {
		id, session, _ := r.begin(User)
		if !r.summary(id).ReplyAt.IsZero() {
			r.Fatal("a user message has no reply")
		}
		reply := time.Now().UTC().Add(123 * time.Millisecond)
		session.Emit(core.Event{Kind: core.EvMessage, Text: "answer", At: reply})
		session.Emit(core.Event{Kind: core.EvMessage, Text: "  "})
		session.Emit(core.Event{Kind: core.EvToolStarted, ItemID: "cmd", Tool: &core.ToolCall{Title: "verify"}})
		done(session, "")
		check(t, r.Rename(id, "new name", ""))
		if got := r.summary(id).ReplyAt; !got.Equal(reply) {
			r.Fatalf("unrelated activity changed reply time to %v, want %v", got, reply)
		}
	})
}

func TestTurnTimeIgnoresTheStepsInBetween(t *testing.T) {
	run(t, func(r *rig) {
		id, session, _ := r.begin(User)
		started := r.summary(id).TurnAt
		if started.IsZero() {
			r.Fatal("a new turn has no time")
		}
		step := time.Now().UTC().Add(time.Second)
		session.Emit(core.Event{Kind: core.EvMessage, Text: "halfway", At: step})
		time.Sleep(2 * time.Second)
		if got := r.summary(id); !got.TurnAt.Equal(started) || !got.Activity.Equal(step) {
			r.Fatalf("turn moved from %v to %v at a step", started, got.TurnAt)
		}
		done(session, "")
		if got := r.summary(id).TurnAt; !got.After(started) {
			r.Fatal("the end of the turn left its time alone", got)
		}
	})
}

func TestCompactIsAnActionOnAnIdleTurn(t *testing.T) {
	run(t, func(r *rig) {
		id, s, _ := r.begin(User)
		turn := r.summary(id).Turn
		if r.Compact(id, turn, "") == nil {
			r.Fatal("accepted while running")
		}
		done(s, "first")
		if r.Compact(id, turn+1, "") == nil {
			r.Fatal("accepted for wrong turn")
		}
		check(t, r.Compact(id, turn, ""))
		in := r.input(s)
		if !in.Compact || in.Steer || in.Text != "" || len(in.Parts) > 0 || in.Origin != core.OriginUser {
			r.Fatal(in)
		}
		ack(s, in)
		s.Emit(core.Event{Kind: core.EvCompacted})
		done(s, "")
		if r.field(in.Markers[0], "data->>'context_seq'") == "" {
			r.Fatal("no receipt")
		}
		for _, word := range []string{"/compact", "/review", "/side", "/btw"} {
			r.send(User, id, word)
			in := r.input(s)
			if in.Text != word || in.Compact {
				r.Fatal(in)
			}
			ack(s, in)
			done(s, "ok")
		}
	})
}

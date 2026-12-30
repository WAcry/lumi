//go:build e2e

package claude

import (
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func TestClaudeComposer(t *testing.T) {
	h := setup(t)
	if h.spec.Instance.ConfigDir == "" {
		t.Skip("requires isolated Messages server")
	}
	h.spec.Settings.Permission = core.PermissionAsk
	dir := filepath.Join(h.spec.Instance.ConfigDir, "skills", "probe")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "SKILL.md")
	if err := os.WriteFile(path, []byte("---\nname: probe\ndescription: Probe\ndisable-model-invocation: true\n---\nEXPANDED-$ARGUMENTS"), 0600); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(h.spec.Cwd, "space file.txt")
	if err := os.WriteFile(file, []byte("ATTACHED-8131"), 0600); err != nil {
		t.Fatal(err)
	}
	pic := filepath.Join(h.spec.Cwd, "pic.png")
	f, err := os.Create(pic)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	f.Close()
	requests := make(chan string, 20)
	h.observe = func(body string) {
		if !strings.Contains(body, "Write the title") {
			requests <- body
		}
	}
	ready := h.open()
	if ready.Settings == nil || !strings.Contains(ready.Settings.Model, "haiku") || ready.Settings.Permission != core.PermissionAsk {
		t.Fatalf("ready %+v", ready.Settings)
	}
	lister := h.adapter.(core.Lister)
	listing, err := lister.List(t.Context(), core.ListQuery{Session: h.Session})
	if err != nil {
		t.Fatal(err)
	}
	for _, cap := range []core.Capability{{Kind: core.CapSkill, Name: "probe", Path: path}, {Kind: core.CapTool, Name: "thread_list", Server: "lumi"}, {Kind: core.CapCommand, Name: "help", Terminal: true}} {
		if !slices.ContainsFunc(listing.Items, func(it core.Capability) bool {
			return it.Kind == cap.Kind && it.Name == cap.Name && it.Server == cap.Server && it.Terminal == cap.Terminal && it.Path == cap.Path
		}) {
			t.Errorf("missing %+v", cap)
		}
	}
	skill := core.Part{Kind: core.PartSkill, Name: "probe", Path: path}
	attach := core.Part{Kind: core.PartFile, Path: file}
	image := core.Part{Kind: core.PartImage, Path: pic}
	cases := []struct {
		parts    []core.Part
		settings core.Settings
		want     []string
	}{
		{[]core.Part{skill, {Kind: core.PartText, Text: "ONE"}}, core.Settings{Permission: core.PermissionEdits, Model: "sonnet", Effort: "low"}, []string{"EXPANDED-ONE", "claude-sonnet", `"effort":"low"`}},
		{[]core.Part{{Kind: core.PartText, Text: "TWO "}, attach, image}, core.Settings{Permission: core.PermissionAuto, Model: "haiku", Effort: "medium"}, []string{"ATTACHED-8131", `"type":"image"`, "claude-haiku"}},
		{[]core.Part{skill, {Kind: core.PartText, Text: "THREE "}, attach}, core.Settings{Permission: core.PermissionAsk, Model: "haiku", Effort: "low"}, []string{"EXPANDED-THREE"}},
	}
	var ids []core.MessageID
	for i, test := range cases {
		id := core.NewMessageID()
		ids = append(ids, id)
		in := core.Input{Origin: core.OriginUser, Text: "Rendered input", Parts: test.parts, Markers: []core.MessageID{id}, Settings: test.settings}
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		err := h.Submit(ctx, in)
		cancel()
		if err != nil {
			t.Fatalf("case %d submit: %v\n%s", i, err, h.Terminal().Text())
		}
		e := h.wait(core.EvInput)
		if e.Text != in.Text || !slices.Equal(e.Markers, in.Markers) {
			t.Fatalf("input %+v", e)
		}
		start := h.wait(core.EvTurnStarted, core.EvInput)
		if start.Kind != core.EvTurnStarted || start.Origin != core.OriginUser || start.Settings == nil || start.Settings.Permission != test.settings.Permission || start.Settings.Effort != test.settings.Effort {
			t.Fatalf("unexpected %+v settings %+v", start, start.Settings)
		}
		if end := h.wait(core.EvTurnCompleted, core.EvInput); end.Kind != core.EvTurnCompleted || end.Outcome != core.OutcomeDone {
			t.Fatal(end)
		}
		select {
		case body := <-requests:
			var req struct {
				Model  string
				Output json.RawMessage `json:"output_config"`
			}
			json.Unmarshal([]byte(body), &req)
			t.Logf("case %d: settings %+v wire %s %s", i, *start.Settings, req.Model, req.Output)
			for _, marker := range test.want {
				if !strings.Contains(body, marker) {
					t.Errorf("case %d missing %s", i, marker)
				}
			}
		case <-time.After(time.Second):
			t.Fatal("no Messages call")
		}
	}
	if b, err := os.ReadFile(filepath.Join(h.spec.Instance.ConfigDir, "settings.json")); err == nil && (strings.Contains(string(b), "effortLevel") || strings.Contains(string(b), `"model"`)) {
		t.Error("settings were persisted")
	}
	if _, err := h.Terminal().Write([]byte("draft")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(250 * time.Millisecond)
	if err := h.Submit(t.Context(), core.Input{Origin: core.OriginUser, Parts: []core.Part{attach}}); !errors.Is(err, core.ErrRejected) || !strings.Contains(err.Error(), "draft") {
		t.Fatalf("draft %v", err)
	}
	h.close()
	h.open()
	for _, id := range ids {
		if ok, err := h.Contains(t.Context(), id); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	h.close()
}

func TestClaudeFullResume(t *testing.T) {
	h := setup(t)
	if h.spec.Instance.ConfigDir == "" {
		t.Skip("requires isolated Messages server")
	}
	h.spec.Instance.Args = append(h.spec.Instance.Args, "--permission-mode", "manual")
	h.spec.Settings.Permission = core.PermissionEdits
	h.open()
	h.submit(core.Input{Text: "Before", Origin: core.OriginUser, Settings: core.Settings{Permission: core.PermissionEdits}})
	h.finish()
	id := h.NativeID()
	term := h.Terminal()
	for _, step := range []string{"decline", "accept", "remembered"} {
		t.Log(step)
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		done := make(chan error, 1)
		in := core.Input{Text: step, Origin: core.OriginUser, Settings: core.Settings{Permission: core.PermissionFull, Effort: "low"}}
		go func() { done <- h.Submit(ctx, in) }()
		if e := h.wait(core.EvNotice); e.Text != "Restarting Claude Code for full access." {
			t.Fatal(e)
		}
		if step != "remembered" {
			q := h.wait(core.EvRequest, core.EvReady).Request
			if q == nil || q.Kind != core.RequestTrust || q.Title != "Allow Claude Code to run without asking for permission?" || !strings.Contains(q.Detail, h.spec.Cwd) {
				t.Fatalf("bypass request %+v", q)
			}
			if err := h.Resolve(ctx, q.ID, core.Resolution{Allow: step == "accept"}); err != nil {
				t.Fatal(err, term.Text())
			}
			if resolved := h.wait(core.EvRequestResolved); resolved.Request.ID != q.ID {
				t.Fatal(resolved)
			}
		}
		ready := h.wait(core.EvReady, core.EvInput)
		err := <-done
		cancel()
		if ready.Kind != core.EvReady || h.NativeID() != id || h.Terminal() != term || ready.Settings == nil {
			t.Fatal("lost session, terminal or settings", ready)
		}
		if step == "decline" {
			if !errors.Is(err, core.ErrRejected) || !strings.Contains(err.Error(), "user declined") || ready.Settings.Permission != core.PermissionEdits {
				t.Fatal(err, ready.Settings)
			}
			h.submit(core.Input{Text: "Still here", Origin: core.OriginUser})
			h.finish()
			if state, err := h.Session.(*session).checkComposer(t.Context(), ""); err != nil || permission(state.Mode) != core.PermissionAsk {
				t.Fatal("failed to restore instance default", state.Mode, err)
			}
			continue
		}
		if err != nil || ready.Settings.Permission != core.PermissionFull {
			t.Fatal(err, ready.Settings, term.Text())
		}
		if start := h.wait(core.EvTurnStarted); start.Settings == nil || start.Settings.Permission != core.PermissionFull || start.Settings.Effort != "low" {
			t.Fatal(start.Settings)
		}
		h.finish()
		if step == "accept" {
			h.submit(core.Input{Text: "Back to manual", Origin: core.OriginUser, Settings: core.Settings{Permission: core.PermissionAsk}})
			h.finish()
		}
	}
	h.close()
}

func TestClaudeLocalCommand(t *testing.T) {
	h := setup(t)
	if h.spec.Instance.ConfigDir == "" {
		t.Skip("requires isolated Messages server")
	}
	h.open()
	h.submit(core.Input{Text: "Before compact", Origin: core.OriginUser})
	h.finish()
	if err := h.Submit(t.Context(), core.Input{Origin: core.OriginUser, Parts: []core.Part{{Kind: core.PartCommand, Name: "missing-lumi-command"}}}); !errors.Is(err, core.ErrRejected) {
		t.Fatal("missing command", err)
	}
	if err := h.Submit(t.Context(), core.Input{Origin: core.OriginUser, Text: "/compact"}); !errors.Is(err, core.ErrRejected) {
		t.Fatal("plain slash command", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	id := core.NewMessageID()
	if err := h.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "/compact", Parts: []core.Part{{Kind: core.PartCommand, Name: "compact"}}, Markers: []core.MessageID{id}}); err != nil {
		t.Fatal(err, h.Terminal().Text())
	}
	in := h.wait(core.EvInput)
	if !slices.Contains(in.Markers, id) {
		t.Fatal(in)
	}
	for range 80 {
		s := h.Session.(*session)
		s.mu.Lock()
		busy := s.busy()
		s.mu.Unlock()
		if !busy {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	h.submit(core.Input{Text: "After compact", Origin: core.OriginUser})
	h.finish()
	h.close()
}

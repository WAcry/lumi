//go:build e2e

package claude

import (
	"context"
	"encoding/json"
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

func imagePart(t *testing.T, dir string) core.Part {
	t.Helper()
	pic := filepath.Join(dir, "pic.png")
	f, err := os.Create(pic)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := png.Encode(f, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	return core.Part{Kind: core.PartImage, Path: pic}
}

func TestClaudeComposer(t *testing.T) {
	h := setup(t)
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
	for deadline := time.Now().Add(5 * time.Second); err == nil && listing.Partial && time.Now().Before(deadline); {
		time.Sleep(30 * time.Millisecond)
		listing, err = lister.List(t.Context(), core.ListQuery{Session: h.Session})
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, cap := range []core.Capability{{Kind: core.CapSkill, Name: "probe"}, {Kind: core.CapTool, Name: "thread_list", Server: "lumi"}, {Kind: core.CapCommand, Name: "compact"}} {
		if !slices.ContainsFunc(listing.Items, func(it core.Capability) bool {
			return it.Kind == cap.Kind && it.Name == cap.Name && it.Server == cap.Server && it.Path == cap.Path
		}) {
			t.Errorf("missing %+v", cap)
		}
	}
	skill := core.Part{Kind: core.PartSkill, Name: "probe", Path: path}
	attach := core.Part{Kind: core.PartFile, Path: file}
	image := imagePart(t, h.spec.Cwd)
	cases := []struct {
		parts    []core.Part
		settings core.Settings
		want     []string
	}{
		{[]core.Part{skill, {Kind: core.PartText, Text: "ONE"}}, core.Settings{Permission: core.PermissionEdits, Model: "sonnet", Effort: "low"}, []string{"EXPANDED-ONE", "claude-sonnet", `"effort":"low"`}},
		{[]core.Part{{Kind: core.PartText, Text: "TWO "}, attach, image}, core.Settings{Permission: core.PermissionAuto, Model: "haiku", Effort: "medium"}, []string{"space file.txt", `"type":"image"`, "claude-haiku"}},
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
			t.Fatalf("case %d submit: %v", i, err)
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
	h.close()
	h.open()
	for _, id := range ids {
		if ok, err := h.Contains(t.Context(), id); err != nil || !ok {
			t.Fatal(ok, err)
		}
	}
	h.close()
}

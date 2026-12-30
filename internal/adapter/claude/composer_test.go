package claude

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestDelivery(t *testing.T) {
	parts := []core.Part{{Kind: core.PartSkill, Name: "plugin:test"}, {Kind: core.PartText, Text: "Check "}, {Kind: core.PartThread, ID: "thr_example"}, {Kind: core.PartTool, Server: "srv", Name: "tool"}}
	in := core.Input{Origin: core.OriginUser, Text: "readable", Steer: true, Parts: parts}
	c, err := delivery(in)
	if err != nil || c.pasting || c.input.Steer || c.Command != "plugin:test" || c.Args["text"] != "Check thr_example mcp__srv__tool" {
		t.Fatalf("%+v %v", c, err)
	}
	in.Parts = append(parts, core.Part{Kind: core.PartFile, Path: "C:/a b"},
		core.Part{Kind: core.PartDirectory, Path: "C:/src"}, core.Part{Kind: core.PartImage, Path: "C:/pic.png"})
	c, err = delivery(in)
	if err != nil || !c.pasting || c.Args["text"] != `/plugin:test Check thr_example mcp__srv__tool @"C:/a b" @C:/src @C:/pic.png` {
		t.Fatalf("%+v %v", c, err)
	}
	s := testSession()
	s.turn = "active"
	if err := s.Submit(t.Context(), in); !errors.Is(err, core.ErrBusy) {
		t.Fatal(err)
	}
	in.Origin = core.OriginAgent
	c, err = delivery(in)
	if err != nil || c.pasting || !c.input.Steer || c.Command != "" || c.Args["text"] != in.Text {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestRejectedInput(t *testing.T) {
	s := testSession()
	for _, p := range []core.Part{
		{Kind: core.PartCommand, Name: "help"},
		{Kind: core.PartSkill, Name: "bad command"},
		{Kind: core.PartFile, Path: "bad\npath"},
	} {
		if err := s.Submit(t.Context(), core.Input{Origin: core.OriginUser, Parts: []core.Part{p}}); !errors.Is(err, core.ErrRejected) {
			t.Errorf("%+v: %v", p, err)
		}
	}
}

func TestCommandConfirmation(t *testing.T) {
	s := testSession()
	s.spec.StateDir = t.TempDir()
	id := core.NewMessageID()
	in := core.Input{Origin: core.OriginUser, Markers: []core.MessageID{id}, Text: "$probe args", Parts: []core.Part{{Kind: core.PartSkill, Name: "probe"}, {Kind: core.PartText, Text: " args"}}}
	c, err := delivery(in)
	if err != nil {
		t.Fatal(err)
	}
	c.ID = "call"
	c.result = make(chan modEvent, 1)
	s.calls[c.ID] = c
	if err := s.remember(c, "pending"); err != nil {
		t.Fatal(err)
	}
	if found, err := s.Contains(t.Context(), id); found || err == nil {
		t.Fatal("ambiguous command can replay")
	}
	s.handle(modEvent{Kind: "result", ID: c.ID})
	s.handle(modEvent{Kind: "input", Door: "command", Source: "plugin", Plugin: "lumi", Text: "<command-name>/probe</command-name><command-args>wrong</command-args>"})
	if len(s.events) != 0 || len(c.result) != 0 {
		t.Fatal("premature confirmation")
	}
	s.handle(modEvent{Kind: "input", Door: "command", Source: "plugin", Plugin: "lumi", Text: "<command-name>/probe</command-name><command-args>args</command-args>"})
	s.handle(modEvent{Kind: "input", Door: "prompt", Source: "composer", Meta: true, Text: "expanded prompt"})
	if len(s.events) != 1 || len(c.result) != 1 {
		t.Fatal("wrong number of acknowledgements")
	}
	if e := <-s.events; e.Kind != core.EvInput || e.Text != in.Text || !slices.Equal(e.Markers, in.Markers) {
		t.Fatal(e)
	}
	if ok, err := s.Contains(t.Context(), id); !ok || err != nil {
		t.Fatal(ok, err)
	}
}

func TestColdList(t *testing.T) {
	dir, project, plug := t.TempDir(), t.TempDir(), t.TempDir()
	put := func(root, path, text string) {
		dest := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dest, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(dir, "settings.json", `{"model":"sonnet","effortLevel":"medium","permissions":{"defaultMode":"acceptEdits"},"enabledPlugins":{"test@local":true}}`)
	put(dir, "skills/example/SKILL.md", "---\nname: demo\ndescription: Example\n---")
	put(dir, "skills/hidden/SKILL.md", "---\nuser-invocable: false\n---")
	put(dir, ".claude.json", `{"mcpServers":{"configured":{"command":"should-never-run"}}}`)
	put(project, ".git", "")
	put(project, ".claude/commands/sub/hello.md", "hello")
	put(project, ".claude/skills/test/SKILL.md", "---\ndisable-model-invocation: true\n---")
	put(plug, ".claude-plugin/plugin.json", `{"name":"test","skills":["./more"],"commands":"./extras"}`)
	put(plug, "more/plugin-skill/SKILL.md", "test")
	put(plug, "extras/check.md", "test")
	data, _ := json.Marshal(map[string]any{"plugins": map[string]any{"test@local": []map[string]string{{"installPath": plug}}}})
	put(dir, "plugins/installed_plugins.json", string(data))
	q := core.ListQuery{Instance: core.Instance{ConfigDir: dir}, Cwd: filepath.Join(project, "sub")}
	a := New(t.TempDir()).(core.Lister)
	l, err := a.List(t.Context(), q)
	if err != nil || !l.Partial {
		t.Fatal(err, l)
	}
	want := map[string]core.CapabilityKind{"demo": core.CapSkill, "test": core.CapSkill, "sub:hello": core.CapCommand, "test:plugin-skill": core.CapSkill, "test:check": core.CapCommand, "configured": core.CapServer, "help": core.CapCommand, "sonnet": core.CapModel, "edits": core.CapPermission}
	for _, it := range l.Items {
		if it.Name == "hidden" || it.Kind == core.CapTool {
			t.Fatal(it)
		}
		if it.Kind == want[it.Name] {
			if (it.Name == "help" && !it.Terminal) || (it.Name == "sonnet" && (!it.Default || it.DefaultEffort != "medium")) || (it.Name == "edits" && !it.Default) {
				t.Fatal(it)
			}
			delete(want, it.Name)
		}
	}
	if len(want) != 0 {
		t.Fatalf("missing %v in %+v", want, l)
	}
	q.Kinds = []core.CapabilityKind{core.CapPermission}
	l, err = a.List(t.Context(), q)
	if err != nil || l.Partial || len(l.Items) != 4 {
		t.Fatal(l, err)
	}
}

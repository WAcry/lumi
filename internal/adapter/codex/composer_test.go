package codex

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestStructuredInput(t *testing.T) {
	in := core.Input{Origin: core.OriginUser, Text: "$demo /file thr_x srv.foo srv.bar", Parts: []core.Part{
		{Kind: core.PartSkill, Name: "demo", Path: "/skill"},
		{Kind: core.PartThread, ID: "thr_x"}, {Kind: core.PartFile, Path: "/file"},
		{Kind: core.PartTool, Server: "srv", Name: "foo"}, {Kind: core.PartTool, Server: "srv", Name: "bar"},
		{Kind: core.PartImage, Path: "/a.png"},
	}}
	want := []object{{"type": "text", "text": in.Text}, {"type": "skill", "name": "demo", "path": "/skill"}, {"type": "mention", "name": "srv", "path": "mcp://srv"}, {"type": "localImage", "path": "/a.png"}}
	if got := structuredInput(in); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	in.Parts = []core.Part{{Kind: core.PartCommand, Name: "review"}, {Kind: core.PartText, Text: " tests"}}
	in.Text = "/review tests"
	if method, p, err := commandRPC(in); err != nil || method != "review/start" || !reflect.DeepEqual(p["target"], object{"type": "custom", "instructions": "tests"}) {
		t.Fatal(method, p, err)
	}
	for _, name := range []string{"help", "compact", "review"} {
		in.Text = "/" + name + " extra"
		in.Parts = []core.Part{{Kind: core.PartCommand, Name: name}, {Kind: core.PartImage}}
		if _, _, err := commandRPC(in); !errors.Is(err, core.ErrRejected) {
			t.Errorf("/%s: %v", name, err)
		}
	}
}

func TestPermissionProfiles(t *testing.T) {
	for _, p := range presets {
		s := testSession()
		params := object{}
		next := core.Settings{Model: "x", Effort: "low", Permission: p.name}
		got, err := s.overrides(t.Context(), params, next, false)
		if err != nil || got != next || params["permissions"] != p.profile || !reflect.DeepEqual(params["approvalPolicy"], p.policy) || params["approvalsReviewer"] != p.reviewer {
			t.Fatal(got, err, params)
		}
		s.spec.Settings, s.effective = next, got
		params = object{}
		if got, err = s.overrides(t.Context(), params, next, false); err != nil || got != next || len(params) > 0 {
			t.Fatal(got, err, params)
		}
		policy, _ := json.Marshal(p.policy)
		if got := permission(p.sandbox, policy, p.reviewer); got != p.name {
			t.Fatal(got)
		}
	}
}

func TestUnknownPolicyIsNotAFullAccessSelection(t *testing.T) {
	for _, policy := range []string{"", "null", `"never"`, `{"granular":{"sandbox_approval":false}}`} {
		if got := permission("dangerFullAccess", json.RawMessage(policy), "user"); got != "" {
			t.Errorf("%q mapped to %q", policy, got)
		}
	}
	s := testSession()
	s.updateSettings(core.Settings{Permission: core.PermissionFull})
	if s.spec.Settings.Permission != "" {
		t.Fatal("native settings changed the user's choice")
	}
}

func TestNativeSettingsWithoutOverride(t *testing.T) {
	s := testSession()
	s.effective = core.Settings{Model: "first", Effort: "low", Permission: core.PermissionAsk}
	native := core.Settings{Model: "second", Effort: "high", Permission: core.PermissionEdits}
	s.updateSettings(native)
	// The bus leaves unselected fields empty. A native change must not make
	// the next delivery look like a reset.
	if s.spec.Settings != (core.Settings{}) || s.effective != native {
		t.Fatal(s.spec.Settings, s.effective)
	}
}

func TestCommandReconciliation(t *testing.T) {
	s := testSession()
	s.spec.StateDir = t.TempDir()
	id := core.NewMessageID()
	if err := os.WriteFile(s.receipt(id), []byte("pending"), 0600); err != nil {
		t.Fatal(err)
	}
	if found, err := s.Contains(t.Context(), id); found || err == nil {
		t.Fatal("ambiguous command can replay")
	}
}

func TestCatalogPages(t *testing.T) {
	pipe := &bytes.Buffer{}
	p := &process{writeJSON: json.NewEncoder(pipe).Encode, wire: make(chan packet, 3)}
	p.wire <- packet{ID: json.RawMessage("1"), Result: json.RawMessage(`{"data":[{"model":"one","isDefault":true}],"nextCursor":"next"}`)}
	p.wire <- packet{ID: json.RawMessage("2"), Result: json.RawMessage(`{"data":[{"model":"two","supportedReasoningEfforts":[{"reasoningEffort":"low"}]}]}`)}
	var out core.Listing
	if err := p.models(t.Context(), configuration{Model: "two", Effort: "low"}, &out); err != nil || len(out.Items) != 2 || out.Items[0].Default || !out.Items[1].Default || out.Items[1].DefaultEffort != "low" || out.Items[1].Efforts[0] != "low" {
		t.Fatal(out, err)
	}
	pipe.Reset()
	if err := p.tools(t.Context(), "id", "", &out); err != nil || !out.Partial || pipe.Len() != 0 {
		t.Fatal(err, out)
	}
	p.wire <- packet{ID: json.RawMessage("3"), Result: json.RawMessage(`{"data":[{"name":"target","tools":{"ping":{"name":"ping"}}}]}`)}
	if err := p.tools(t.Context(), "id", "target", &out); err != nil {
		t.Fatal(err)
	}
	var request struct{ Params object }
	if err := json.Unmarshal(pipe.Bytes(), &request); err != nil || request.Params["threadId"] != "id" || request.Params["serverName"] != "target" {
		t.Fatal(err, request)
	}
}

func TestCommands(t *testing.T) {
	list, err := New().(core.Lister).List(t.Context(), core.ListQuery{Kinds: []core.CapabilityKind{core.CapCommand}})
	if err != nil || len(list.Items) != 2 || list.Items[0].Name != "review" || list.Items[1].Name != "compact" {
		t.Fatal(list, err)
	}
}

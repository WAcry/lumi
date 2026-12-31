//go:build e2e

package claude

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func TestClaudeCompactionAndRawSlashText(t *testing.T) {
	h := setup(t)
	h.open()
	before := h.NativeID()
	h.submit(core.Input{Origin: core.OriginUser, Text: "Before compact"})
	h.finish()
	for _, name := range []string{"compact", "clear"} {
		id := core.NewMessageID()
		in := core.Input{Origin: core.OriginUser, Markers: []core.MessageID{id}, Compact: name == "compact"}
		if !in.Compact {
			in.Text = "/" + name
			in.Parts = []core.Part{{Kind: core.PartText, Text: in.Text}}
		}
		if err := h.Submit(t.Context(), in); err != nil {
			t.Fatal(err)
		}
		h.wait(core.EvTurnStarted)
		if name == "compact" {
			h.wait(core.EvCompacted)
		} else {
			h.wait(core.EvReady)
			if h.NativeID() == before {
				t.Fatal("no change after clear")
			}
			t.Log("clear", before, h.NativeID())
		}
		if e := h.wait(core.EvInput); !slices.Equal(e.Markers, in.Markers) {
			t.Fatal(e)
		}
		h.finish()
		h.close()
		h.open()
		if ok, err := h.Contains(t.Context(), id); !ok || err != nil {
			t.Fatal(name, ok, err)
		}
	}
	h.submit(core.Input{Origin: core.OriginUser, Text: "After clear"})
	h.finish()
	h.close()
}

func TestClaudeCapabilities(t *testing.T) {
	h := setup(t)
	var calls atomic.Int32
	h.observe = func(string) { calls.Add(1) }
	q := core.ListQuery{Cwd: h.spec.Cwd, Instance: h.spec.Instance, Env: h.spec.Env, Kinds: []core.CapabilityKind{core.CapModel, core.CapSkill}}
	list := func(label string) core.Listing {
		start := time.Now()
		caps, err := h.adapter.(core.Lister).List(t.Context(), q)
		t.Logf("%s caps.list %v, items=%d", label, time.Since(start), len(caps.Items))
		if err != nil || !slices.ContainsFunc(caps.Items, func(c core.Capability) bool {
			return c.Kind == core.CapModel && c.Name == "sonnet" && len(c.Efforts) > 0
		}) {
			t.Fatal(caps, err)
		}
		for _, c := range caps.Items {
			if c.Kind != core.CapModel && c.Kind != core.CapSkill || slices.Contains([]string{"compact", "clear", "config", "reload-skills", "agents", "doctor", "focus", "reload-plugins"}, c.Name) {
				t.Errorf("%s surfaced a command: %+v", label, c)
			}
		}
		return caps
	}
	list("cold")
	list("cached")
	h.open()
	q.Session = h.Session
	list("live")
	if calls.Load() != 0 {
		t.Fatal("model request during capability listing")
	}
	h.close()
}

func TestClaudeEntrypoint(t *testing.T) {
	var first []string
	for _, label := range []string{"lumi", "sdk-ts", "lumi-artifact"} {
		h := setup(t)
		if label == "sdk-ts" {
			h.spec.Instance.Env = map[string]string{"CLAUDE_CODE_ENTRYPOINT": label}
			h.spec.Env = append(h.spec.Env, "CLAUDE_CODE_ENTRYPOINT="+label)
		}
		if label == "lumi-artifact" {
			h.spec.Env = append(h.spec.Env, "CLAUDE_CODE_ARTIFACT=1")
		}
		ch := make(chan string, 4)
		h.observe = func(body string) {
			if strings.Contains(body, "LUMI_ARTIFACT_PROBE") {
				ch <- body
			}
		}
		h.open()
		marker := core.NewMessageID()
		h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_ARTIFACT_PROBE", Markers: []core.MessageID{marker}, Settings: h.spec.Settings})
		h.finish()
		h.close()
		var req struct {
			System []struct{ Text string }
			Tools  []struct{ Name string }
		}
		var body string
		select {
		case body = <-ch:
		default:
			t.Fatal("missing Messages request")
		}
		if strings.Contains(body, string(marker)) {
			t.Fatal("marker leaked")
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Fatal(err)
		}
		var names []string
		var prompt string
		for _, b := range req.System {
			prompt += b.Text
		}
		for _, tool := range req.Tools {
			names = append(names, tool.Name)
		}
		slices.Sort(names)
		t.Logf("%s: %d tools %v, %d system bytes, %d Artifact mentions", label, len(names), names, len(prompt), strings.Count(prompt, "Artifact"))
		if label == "lumi-artifact" {
			continue
		}
		if !strings.Contains(prompt, "cc_entrypoint="+label) {
			t.Errorf("missing entrypoint %q", label)
		}
		if strings.Contains(prompt, "Artifact") || slices.ContainsFunc(names, func(s string) bool { return strings.Contains(s, "Artifact") }) {
			t.Error("unexpected Artifact")
		}
		if first != nil && !slices.Equal(names, first) {
			t.Errorf("different tools %v -> %v", first, names)
		}
		first = names
	}
}

func TestClaudeFullAndReset(t *testing.T) {
	h := setup(t)
	const settings = `{"model":"sonnet","effortLevel":"medium","permissions":{"defaultMode":"acceptEdits"}}`
	path := filepath.Join(h.spec.Instance.ConfigDir, "settings.json")
	if err := os.WriteFile(path, []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	h.open()
	pid := h.Session.(*session).proc.PID
	for _, p := range []core.Permission{core.PermissionFull, core.PermissionAsk, core.PermissionEdits, core.PermissionAuto, ""} {
		in := core.Input{Origin: core.OriginUser, Text: "Settings", Settings: core.Settings{Model: "opus", Effort: "low", Permission: p}}
		if p == "" {
			in.Settings = core.Settings{}
		}
		h.submit(in)
		h.finish()
		if h.Session.(*session).proc.PID != pid {
			t.Fatal("restarted")
		}
	}
	h.close()
	if b, err := os.ReadFile(path); err != nil || string(b) != settings {
		t.Fatal("persisted settings", string(b), err)
	}
}

func TestClaudeInterruptBeforeFirstResponse(t *testing.T) {
	h := setup(t)
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	defer close(release)
	h.observe = func(body string) {
		if strings.Contains(body, "WAIT_FOR_INTERRUPT") {
			select {
			case started <- struct{}{}:
			case <-ctx.Done():
			}
			select {
			case <-release:
			case <-ctx.Done():
			}
		}
	}
	h.open()
	id := core.NewMessageID()
	done := make(chan error, 1)
	go func() {
		done <- h.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "WAIT_FOR_INTERRUPT",
			Markers: []core.MessageID{id}, Settings: h.spec.Settings})
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	start := h.wait(core.EvTurnStarted, core.EvInput)
	if start.Kind != core.EvTurnStarted || start.Origin != core.OriginUser || start.TurnID == "" {
		t.Fatal(start)
	}
	select {
	case err := <-done:
		t.Fatal("command start acknowledged delivery before replay", err)
	default:
	}
	if err := h.Interrupt(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	in := h.wait(core.EvInput, core.EvTurnStarted)
	if in.Kind != core.EvInput || in.TurnID != start.TurnID || !slices.Equal(in.Markers, []core.MessageID{id}) {
		t.Fatal(in)
	}
	end := h.wait(core.EvTurnCompleted, core.EvTurnStarted)
	if end.Outcome != core.OutcomeInterrupted || end.TurnID != start.TurnID {
		t.Fatal(end)
	}
	h.close()
}

func TestUnreadSteer(t *testing.T) {
	for _, stop := range []string{"interrupt", "crash"} {
		t.Run(stop, func(t *testing.T) {
			h := setup(t)
			h.open()
			h.submit(core.Input{Origin: core.OriginUser, Text: "List 80 numbered names"})
			h.wait(core.EvTextDelta)
			s := h.Session.(*session)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() {
				done <- h.Submit(ctx, core.Input{Origin: core.OriginUser, Text: "UNREAD", Steer: true, Markers: []core.MessageID{core.NewMessageID()}})
			}()
			pending := false
			for !pending {
				if err := s.do(ctx, func() error { pending = len(s.pending) > 0; return nil }); err != nil {
					t.Fatal(err)
				}
				time.Sleep(time.Millisecond)
			}
			if stop == "interrupt" {
				if err := s.Interrupt(ctx); err != nil {
					t.Fatal(err)
				}
			} else if err := s.proc.Kill(); err != nil {
				t.Fatal(err)
			}
			err := <-done
			if err == nil || errors.Is(err, context.DeadlineExceeded) || stop == "interrupt" && !errors.Is(err, core.ErrRejected) {
				t.Fatal("unexpected submit result", err)
			}
			t.Log("unread steer", err)
			if stop == "interrupt" {
				if e := h.wait(core.EvTurnCompleted); e.Outcome != core.OutcomeInterrupted {
					t.Fatal(e)
				}
				h.close()
			} else {
				h.wait(core.EvExited)
				h.spec.NativeID = h.NativeID()
				h.open()
				h.submit(core.Input{Origin: core.OriginUser, Text: "Resumed"})
				h.finish()
				h.close()
			}
		})
	}
}

func TestClaudePublicSummary(t *testing.T) {
	h := setup(t)
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_PUBLIC_SUMMARY"})
	delta := h.wait(core.EvReasoningDelta)
	summary := h.wait(core.EvReasoning)
	if delta.Text != "Checking the result." || summary.Text != delta.Text || summary.ItemID != delta.ItemID {
		t.Fatal(delta, summary)
	}
	if body := h.finish(); body != "OK" {
		t.Fatal(body)
	}
	u := h.wait(core.EvUsage).Usage
	if u.Last == nil || u.Last.Input != 100 || u.Last.Output != 5 || u.ContextTokens != 105 {
		t.Fatalf("usage %+v last %+v", u, u.Last)
	}
	h.close()
}

func TestClaudeTitleMatchesRuntimeDefault(t *testing.T) {
	h := setup(t)
	h.spec.Settings = core.Settings{}
	var regular, naming atomic.Value
	h.observe = func(body string) {
		var req struct{ Model string }
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Error(err)
		}
		if strings.Contains(body, "TITLE_MARKER") {
			naming.Store(req.Model)
		} else if strings.Contains(body, "CHAT_MARKER") && !strings.Contains(body, "Write the title") {
			regular.Store(req.Model)
		}
	}
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "CHAT_MARKER"})
	h.finish()
	h.close()
	title, err := h.adapter.(core.Titler).Title(t.Context(), h.spec, "TITLE_MARKER Write the title")
	if err != nil || title != "Lumi test" || regular.Load() == nil || regular.Load() != naming.Load() {
		t.Fatalf("title %q sent to %v, default %v, error %v", title, naming.Load(), regular.Load(), err)
	}
}

func TestClaudeTitle(t *testing.T) {
	for _, tc := range []struct {
		name, defaults, pinned, want string
	}{
		{"native", "", "", "claude-sonnet-5-5"},
		{"instance", "opus", "", "opus"},
		{"pinned", "sonnet", "claude-opus-5-5", "claude-opus-5-5"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := setup(t)
			if err := os.WriteFile(filepath.Join(h.spec.Instance.ConfigDir, "settings.json"), []byte(`{"env":{"ANTHROPIC_MODEL":"claude-sonnet-5-5"}}`), 0600); err != nil {
				t.Fatal(err)
			}
			h.spec.Instance.Defaults.Model, h.spec.Instance.TitleModel = tc.defaults, tc.pinned
			if tc.defaults != "" {
				h.spec.Instance.DisabledModels = []string{"haiku"}
			}
			var calls atomic.Int32
			h.observe = func(body string) {
				calls.Add(1)
				var req struct {
					Model string
					Tools []struct{ Name string }
				}
				if err := json.Unmarshal([]byte(body), &req); err != nil || !strings.Contains(req.Model, tc.want) ||
					len(req.Tools) > 0 || strings.Count(body, core.TitleInstructions) != 1 ||
					!strings.Contains(body, "TITLE_MARKER") || strings.Contains(body, "UNRELATED_DOC") {
					t.Errorf("unexpected Claude title request: %s %v %v", req.Model, req.Tools, err)
				}
			}
			// A literal file mention in the typed text must not attach its contents.
			for _, path := range []string{
				filepath.Join(h.spec.Cwd, "notes.txt"),
				filepath.Join(h.spec.Cwd, "CLAUDE.md"),
				filepath.Join(h.spec.Instance.ConfigDir, "CLAUDE.md"),
			} {
				if err := os.WriteFile(path, []byte("UNRELATED_DOC"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			title, err := h.adapter.(core.Titler).Title(t.Context(), h.spec, "TITLE_MARKER Write the title @notes.txt")
			if err != nil || title != "Lumi test" || calls.Load() != 1 {
				t.Fatal(err, title, calls.Load())
			}
			if tc.defaults != "" {
				h.spec.Instance.DisabledModels = []string{h.spec.Instance.NamingModel()}
				title, err = h.adapter.(core.Titler).Title(t.Context(), h.spec, "TITLE_MARKER Write the title")
				if err != nil || title != "" || calls.Load() != 1 {
					t.Fatal(err, title, calls.Load())
				}
			}
		})
	}
}

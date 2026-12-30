//go:build e2e

package claude

import (
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestClaudeIdleResume(t *testing.T) {
	t.Setenv("LUMI_LIVE_E2E", "0")
	h := setup(t)
	var continued atomic.Bool
	h.observe = func(body string) {
		if strings.Contains(body, "LUMI_FIRST_IDLE") && strings.Contains(body, "LUMI_SECOND_IDLE") {
			continued.Store(true)
		}
	}
	r := adaptertest.StartWithIdleUnload(t, h.adapter, h.spec, "LUMI_FIRST_IDLE", time.Second)
	first := r.Idle(1).(*session)
	second := r.ResumeAfterIdle(first, "LUMI_SECOND_IDLE").(*session)
	if second.spec.NativeID != first.NativeID() || !continued.Load() {
		t.Fatal("Claude did not resume the original Messages history")
	}
}

func TestClaudeBackground(t *testing.T) {
	t.Setenv("LUMI_LIVE_E2E", "0")
	h := setup(t)
	h.open()
	h.submit(core.Input{Origin: core.OriginUser, Text: "LUMI_BACKGROUND_TEST"})
	e := h.wait(core.EvRequest, core.EvToolCompleted)
	if e.Request != nil {
		if e.Request.Tool != "Bash" || !strings.Contains(e.Request.Detail, "sleep 6") {
			t.Fatal("unexpected request", e.Request)
		}
		if err := h.Resolve(t.Context(), e.Request.ID, core.Resolution{Allow: true}); err != nil {
			t.Fatal(err)
		}
		e = h.wait(core.EvToolCompleted)
	}
	if e.Tool.Status != "ok" {
		t.Fatal(e.Tool)
	}
	h.wait(core.EvBackground) // emitted by Stop, separately from the mod's tool result
	h.finish()
	if !h.Session.(core.BackgroundWork).Busy() {
		t.Fatal("Stop did not report the background shell")
	}
}

func TestClaudeNativeSession(t *testing.T) {
	t.Setenv("LUMI_LIVE_E2E", "0")
	h := setup(t)
	cmd, err := command(h.spec, sessionID(), "mod", "http://127.0.0.1/")
	if err != nil || !slices.Contains(cmd.Environ(), "CLAUDE_CODE_DISABLE_AGENT_VIEW=1") {
		t.Fatal("Agent View not disabled", err)
	}
	r := adaptertest.Start(t, h.adapter, h.spec, "first")
	s := r.Idle(1).(*session)
	before := s.NativeID()
	inventory, err := s.send(t.Context(), &call{Query: "list"})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range inventory.Inventory.Commands {
		if c.Name == "bg" {
			t.Fatal("/bg still available")
		}
	}
	if _, err := s.term.Write([]byte("\x1b[D")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond)
	if !strings.Contains(s.term.Text(), "first") {
		t.Fatal("left arrow left the conversation", s.term.Text())
	}
	if _, err := s.checkComposer(t.Context(), ""); err != nil {
		t.Fatal("composer unavailable after left arrow", err)
	}
	if err := s.paste("/clear"); err != nil {
		t.Fatal(err)
	}
	state, _ := r.Wait(func(t bus.Thread) bool { return t.NativeID != "" && t.NativeID != before })
	current := state.NativeID
	if current != s.NativeID() {
		t.Fatal("native session mismatch")
	}
	t.Log("clear", before, current)
	var notice bool
	for _, e := range r.History() {
		if e.Kind == core.EvNotice && strings.Contains(e.Text, current) {
			notice = true
		}
	}
	if !notice {
		t.Fatal("no notice for session change")
	}
	r.Restart(New(t.TempDir()))
	r.Say("after restart")
	s = r.Idle(2).(*session)
	if s.NativeID() != current {
		t.Fatal("resumed original session")
	}
	if err := s.paste("/exit"); err != nil {
		t.Fatal(err)
	}
	state, _ = r.Wait(func(t bus.Thread) bool { return !t.Loaded })
	if state.State != ledger.Idle || state.Problem != "" {
		t.Fatal(state)
	}
	r.Say("after exit")
	s = r.Idle(3).(*session)
	if s.NativeID() != current {
		t.Fatal("did not resume after /exit")
	}
	if err := s.paste("/resume " + before); err != nil {
		t.Fatal(err)
	}
	r.Wait(func(t bus.Thread) bool { return t.NativeID == before })
	if s.NativeID() != before {
		t.Fatal("no resume")
	}
	if err := s.paste("/bg"); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); !strings.Contains(s.term.Text(), "Unknown command: /bg"); {
		if time.Now().After(deadline) {
			t.Fatal("expected /bg to be unavailable", s.term.Text())
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, err := s.checkComposer(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := s.term.Write([]byte{3}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(150 * time.Millisecond)
	}
	state, _ = r.Wait(func(t bus.Thread) bool { return !t.Loaded })
	if state.State != ledger.Idle || state.Problem != "" {
		t.Fatal("Ctrl+C did not cleanly unload the session", state)
	}
}

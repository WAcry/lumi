//go:build e2e

package codex

import (
	"context"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"charm.land/cvt"
	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/adapter/terminal"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

type console struct {
	*testing.T
	core.Terminal
	detach func()
	exited chan struct{}
}

func attach(t *testing.T, s *session) *console {
	t.Helper()
	term := s.Terminal()
	_, out, detach, err := term.Attach()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(detach)
	c := &console{t, term, detach, make(chan struct{})}
	go func() {
		defer close(c.exited)
		for data := range out {
			if data == nil {
				t.Error("viewer overflow")
			}
		}
	}()
	return c
}

func (c *console) keys(data string) {
	c.Helper()
	if _, err := c.Write([]byte(data)); err != nil {
		c.Fatal(err)
	}
}

func (c *console) enter(text string) {
	c.Helper()
	c.keys("\x1b[200~" + text + "\x1b[201~")
	time.Sleep(220 * time.Millisecond)
	c.keys("\r")
}

func (c *console) wait(text string, present bool) {
	c.Helper()
	deadline := time.Now().Add(12 * time.Second)
	trusted := false
	for {
		screen := c.Text()
		if strings.Contains(screen, text) == present {
			return
		}
		if !trusted && strings.Contains(screen, "Trust and continue") {
			// Only this test's empty temporary working directory.
			time.Sleep(180 * time.Millisecond)
			c.keys("\r")
			trusted = true
		}
		if time.Now().After(deadline) {
			c.Fatalf("want %q visible=%v\n%s", text, present, screen)
		}
		select {
		case <-c.exited:
			c.Fatalf("TUI exited waiting for %q", text)
		case <-time.After(40 * time.Millisecond):
		}
	}
}

func (c *console) closed() {
	c.Helper()
	select {
	case <-c.exited:
	case <-time.After(6 * time.Second):
		c.Fatal("TUI still running", c.Text())
	}
}

func TestTUI(t *testing.T) {
	release := make(chan struct{}, 2)
	var turns atomic.Int32
	spec, _, _ := responsesStub(t, "Lumi", func(_ int, body string) object {
		if strings.Contains(body, `\"thread_source\":\"thread_title\"`) {
			return object{"type": "message", "id": "title", "role": "assistant", "content": []object{{"type": "output_text", "text": "Test session"}}}
		}
		n := int(turns.Add(1))
		switch n {
		case 3, 5:
			return object{"type": "function_call", "call_id": fmt.Sprint("cmd", n), "name": "exec_command",
				"arguments": `{"cmd":"echo LUMI","sandbox_permissions":"require_escalated","justification":"Allow the integration test?"}`}
		case 4, 6:
			// Check both prompts disappear before the turn can finish.
			select {
			case <-release:
			case <-t.Context().Done():
				return nil
			}
		case 7:
			return nil
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": fmt.Sprint("ANSWER#", n)}}}
	})
	r := adaptertest.Start(t, New(t.TempDir()), spec, "HELLO_FROM_LUMI")
	s := r.Idle(1).(*session)
	c := attach(t, s)
	c.wait("ANSWER#1", true)
	c.enter("/model --reasoning=high")
	c.wait("Luna high", true)
	r.Wait(func(t bus.Thread) bool { return t.Effective.Effort == "high" && t.Effort == "high" })
	c.enter("SENT_NATIVELY")
	r.Idle(2)
	c.wait("ANSWER#2", true)

	for n := range 2 {
		if n == 0 {
			medium := "medium"
			if err := r.Configure(r.ID, bus.SettingsPatch{Effort: &medium}, ""); err != nil {
				t.Fatal(err)
			}
			r.Say("APPROVE_IN_TUI")
		} else {
			c.enter("APPROVE_IN_LUMI")
		}
		state, _ := r.Wait(func(t bus.Thread) bool { return len(t.Requests) == 1 })
		c.wait("Allow the integration test?", true)
		if n == 0 {
			c.keys("y")
		} else if err := r.Resolve(t.Context(), string(r.ID)+"/"+state.Requests[0].ID, core.Resolution{Allow: true}, nil); err != nil {
			t.Fatal(err)
		}
		c.wait("Allow the integration test?", false)
		r.Wait(func(t bus.Thread) bool { return len(t.Requests) == 0 && t.State == ledger.Running })
		release <- struct{}{}
		r.Idle(3 + n)
		c.wait(fmt.Sprint("ANSWER#", 4+2*n), true)
		c.wait("Luna medium", true)
	}

	r.Say("INTERRUPT_FROM_TUI")
	r.Wait(func(t bus.Thread) bool { return t.Turn == 5 && t.State == ledger.Running })
	c.wait("INTERRUPT_FROM_TUI", true)
	c.keys("\x1b")
	r.Idle(5)
	var inputs, starts, ends int
	want := []string{"HELLO_FROM_LUMI", "SENT_NATIVELY", "APPROVE_IN_TUI", "APPROVE_IN_LUMI", "INTERRUPT_FROM_TUI"}
	for _, e := range r.History() {
		switch e.Kind {
		case core.EvInput:
			if inputs >= len(want) || e.Origin != core.OriginUser || e.Text != want[inputs] || len(e.Markers) != 1-inputs%2 {
				t.Fatalf("input %d: %+v", inputs, e)
			}
			inputs++
		case core.EvTurnStarted:
			if e.Origin != core.OriginUser {
				t.Fatal("wrong turn origin", e)
			}
			starts++
		case core.EvTurnCompleted:
			ends++
			if (ends == 5) != (e.Outcome == core.OutcomeInterrupted) {
				t.Fatal(e)
			}
		}
	}
	if inputs != 5 || starts != 5 || ends != 5 {
		t.Fatal(inputs, starts, ends)
	}

	first := s.term.current()
	c.enter("/exit")
	c.closed()
	if r.Idle(5) != s {
		t.Fatal("exiting the TUI replaced the Lumi session")
	}
	r.Say("AFTER_EXIT")
	r.Idle(6)
	again := attach(t, s)
	again.wait("AFTER_EXIT", true)
	second := s.term.current()
	if second == first {
		t.Fatal("did not restart TUI")
	}
	paint, _, cancel, err := s.Terminal().Attach()
	if err != nil {
		t.Fatal(err)
	}
	client := cvt.NewEmulator(terminal.Cols, terminal.Rows)
	defer client.Close()
	go io.Copy(io.Discard, client)
	client.Write(paint)
	if !strings.Contains(client.String(), "AFTER_EXIT") {
		t.Fatal("missing history on repaint", client.String())
	}
	again.detach()
	if s.term.current() != second {
		t.Fatal("one viewer closed another")
	}
	cancel()
	if s.term.current() != nil {
		t.Fatal("last viewer left TUI running")
	}
	last := attach(t, s)
	last.keys("/status") // TerminalView pre-fills a slash command immediately.
	last.wait("AFTER_EXIT", true)
	last.wait("/status", true)
	proc := s.term.current().proc
	r.Close()
	last.closed()
	select {
	case <-proc.done:
	default:
		t.Fatal("TUI outlived session")
	}
}

func TestCLIDisconnect(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	spec := isolatedSpec(t, func(int) object {
		return object{"type": "message", "id": "alive", "role": "assistant", "content": []object{{"type": "output_text", "text": "CONNECTED"}}}
	})
	s := openSession(t, ctx, New(t.TempDir()), spec)
	marker := submit(t, ctx, s, core.OriginUser, "before disconnect", false)
	expect(t, ctx, s, core.EvTurnCompleted)
	c := attach(t, s)
	c.wait("CONNECTED", true)
	oldTUI := s.term.current().proc
	var oldServer *child
	if err := s.do(ctx, func(p *process) error {
		oldServer = p.server
		return p.conn.Close()
	}); err != nil {
		t.Fatal(err)
	}
	expect(t, ctx, s, core.EvReady)
	c.closed()
	for _, old := range []*child{oldServer, oldTUI} {
		if running(old.pid) {
			t.Fatal("old process still running", old.pid)
		}
	}
	checkContains(t, ctx, s, marker)
	attach(t, s).wait("CONNECTED", true)
}

//go:build e2e

package claude

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestClaudeSubagent(t *testing.T) {
	for _, action := range []string{"allow", "deny", "background", "interrupt", "stop", "cancelApproval"} {
		t.Run(action, func(t *testing.T) {
			h := setup(t)
			h.spec.Instance.Args = []string{"--permission-mode", "manual"}
			background := action == "background" || action == "stop" || action == "cancelApproval"
			task := "LUMI_AGENT"
			if background {
				task = "LUMI_AGENT_BG"
			}
			running := make(chan context.Context, 1)
			release := make(chan struct{})
			h.childStream = func(ctx context.Context) {
				running <- ctx
				select {
				case <-release:
				case <-ctx.Done():
				case <-t.Context().Done():
				}
			}
			const idle = 300 * time.Millisecond
			r := adaptertest.StartWithIdleUnload(t, h.adapter, h.spec, task, idle)
			thread, s := r.Wait(func(th bus.Thread) bool {
				return len(th.Requests) == 1 && (!background || th.State == ledger.Idle)
			})
			q := thread.Requests[0]
			if q.Kind != core.RequestPermission || q.Tool != "Bash" || q.Title != "Bash: mkdir childdir" {
				t.Fatal(q)
			}
			if action == "cancelApproval" {
				// The parent has returned but the CLI still owns a background agent.
				if err := s.Interrupt(t.Context()); err != nil {
					t.Fatal(err)
				}
				r.Wait(func(th bus.Thread) bool { return len(th.Requests) == 0 && !s.(core.BackgroundWork).Busy() })
				return
			}
			allow := action != "deny"
			if err := r.Resolve(t.Context(), string(r.ID)+"/"+q.ID, core.Resolution{Allow: allow}, nil); err != nil {
				t.Fatal(err)
			}
			var child context.Context
			select {
			case child = <-running:
			case <-time.After(10 * time.Second):
				t.Fatal("missing child response")
			}
			if _, err := os.Stat(filepath.Join(h.spec.Cwd, "childdir")); allow && err != nil || !allow && !os.IsNotExist(err) {
				t.Fatalf("Bash allow=%t: %v", allow, err)
			}
			switch action {
			case "interrupt", "stop":
				r.CancelChild(action == "stop", child)
				return
			case "background":
				if !s.(core.BackgroundWork).Busy() {
					t.Fatal("background agent lost at parent turn end")
				}
				time.Sleep(2 * idle)
				if state, live, _ := r.Lookup(r.ID); !state.Loaded || live != s || len(state.Requests) != 0 {
					t.Fatal(state)
				}
			}
			close(release)
			want := []string{"PARENT_TEXT"}
			if background {
				want = append(want, "OK") // Autonomous turn on task completion.
			}
			if r.Idle(len(want)) != s || s.(core.BackgroundWork).Busy() {
				t.Fatal("unexpected session or stale background agent")
			}
			if body := r.CheckAgent("CHILD_TEXT"); strings.Count(body, "LUMI_CHILD") != 1 {
				t.Fatal("missing task in transcript", body)
			}
			var starts, ends int
			var messages, results []string
			for _, e := range r.History() {
				switch e.Kind {
				case core.EvToolStarted:
					starts++
					if e.Tool.Name != "Agent" || e.Tool.Title != "Agent: Check workspace" {
						t.Fatal(e.Tool)
					}
				case core.EvToolCompleted:
					ends++
					if e.Tool.Name != "Agent" || e.Tool.Status != "ok" || !background && !strings.Contains(e.Tool.Output, "CHILD_TEXT") {
						t.Fatal(e.Tool)
					}
				case core.EvMessage:
					messages = append(messages, e.Text)
				case core.EvTurnCompleted:
					results = append(results, e.Text)
				}
			}
			if starts != 1 || ends != 1 || !slices.Equal(messages, want) || !slices.Equal(results, want) {
				t.Fatalf("tools %d/%d, messages %q, results %q", starts, ends, messages, results)
			}
		})
	}
}

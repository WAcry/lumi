//go:build e2e

package codex

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/adapter/adaptertest"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

func TestCLISubagent(t *testing.T) {
	for _, action := range []string{"finish", "interrupt", "stop", "wait", "v1", "cancelApproval"} {
		t.Run(action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			running := make(chan context.Context, 1)
			release := make(chan struct{})
			spec, _ := responsesEndpoint(t, func(request context.Context, n int, body string) object {
				var req struct {
					Input []struct {
						CallID          string `json:"call_id"`
						Content, Output json.RawMessage
					}
				}
				if err := json.Unmarshal([]byte(body), &req); err != nil || len(req.Input) == 0 {
					t.Errorf("missing input: %v", err)
					return nil
				}
				last := req.Input[len(req.Input)-1]
				text := "PARENT_TEXT"
				switch {
				case n == 1:
					if action == "v1" {
						return object{"type": "function_call", "call_id": "spawn", "namespace": "multi_agent_v1", "name": "spawn_agent", "arguments": `{"fork_context":false,"message":"LUMI_CHILD"}`}
					}
					return object{"type": "function_call", "call_id": "spawn", "namespace": "agents", "name": "spawn_agent", "arguments": `{"fork_turns":"none","task_name":"worker","message":"LUMI_CHILD"}`}
				case last.CallID == "spawn":
					if action == "wait" || action == "interrupt" {
						return object{"type": "function_call", "call_id": "wait", "name": "wait_agent", "namespace": "agents", "arguments": "{}"}
					}
				case strings.Contains(string(last.Content), "LUMI_CHILD"):
					return object{"type": "function_call", "call_id": "cmd", "name": "exec_command", "arguments": `{"cmd":"echo LUMI_TEST","sandbox_permissions":"require_escalated","justification":"Allow the local test?"}`}
				case last.CallID == "cmd":
					if !strings.Contains(string(last.Output), "LUMI_TEST") {
						t.Errorf("child command failed: %s", last.Output)
					}
					running <- request
					select {
					case <-request.Done():
					case <-ctx.Done():
					case <-release:
					}
					text = "CHILD_TEXT"
				}
				return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": text}}}
			})
			if action == "v1" {
				spec.Settings.Model = "gpt-5.6-luna"
			} else {
				spec.Instance.Args = append(spec.Instance.Args, "features.multi_agent_v2.enabled=true", `features.multi_agent_v2.tool_namespace="agents"`, "features.multi_agent_v2.max_concurrent_threads_per_session=33")
			}
			// Keep the shared server alive so closing the parent alone cannot stop a child.
			a := New()
			other := openSession(t, ctx, a, spec)
			const idle = 300 * time.Millisecond
			r := adaptertest.StartWithIdleUnload(t, a, spec, "SPAWN", idle)
			thread, s := r.Wait(func(th bus.Thread) bool { return len(th.Requests) == 1 })
			q := thread.Requests[0]
			if q.Kind != core.RequestPermission || !strings.Contains(q.Title, "echo LUMI_TEST") || thread.State != ledger.Running {
				t.Fatal(thread)
			}
			if action == "cancelApproval" {
				if err := r.Interrupt(ctx, r.ID, thread.Turn); err != nil {
					t.Fatal(err)
				}
				state, _ := r.Wait(func(th bus.Thread) bool { return th.Held && th.State == ledger.Idle })
				if len(state.Requests) != 0 {
					t.Fatal("stale approval", state.Requests)
				}
				return
			}
			if err := r.Resolve(ctx, string(r.ID)+"/"+q.ID, core.Resolution{Allow: true}, nil); err != nil {
				t.Fatal(err)
			}
			var child context.Context
			select {
			case child = <-running:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			time.Sleep(2 * idle)
			if state, live, _ := r.Lookup(r.ID); state.State != ledger.Running || state.Turn != 1 || !state.Loaded || live != s || len(state.Requests) != 0 || !s.(core.BackgroundWork).Busy() {
				t.Fatal(state)
			}
			if action == "stop" || action == "interrupt" {
				r.CancelChild(action == "stop", child)
			} else {
				close(release)
				if r.Idle(1) != s || s.(core.BackgroundWork).Busy() {
					t.Fatal("unexpected session or stale native child")
				}
				var titles, messages, results []string
				for _, e := range r.History() {
					switch e.Kind {
					case core.EvToolCompleted:
						titles = append(titles, e.Tool.Title)
					case core.EvMessage:
						messages = append(messages, e.Text)
					case core.EvTurnCompleted:
						results = append(results, e.Text)
					}
				}
				want := []string{"Agent: /root/worker"}
				if action == "v1" {
					want = []string{"Spawn agent"}
				}
				if action == "wait" {
					want = append(want, "Wait for agents")
				}
				if !slices.Equal(titles, want) || !slices.Equal(messages, []string{"PARENT_TEXT"}) || !slices.Equal(results, messages) {
					t.Fatalf("tools %q, messages %q, results %q", titles, messages, results)
				}
			}
			if err := other.do(ctx, func(*process) error { return nil }); err != nil {
				t.Fatal(err)
			}
			for len(other.events) > 0 {
				e := <-other.events
				switch e.Kind {
				case core.EvNotice, core.EvUsage:
				default:
					t.Fatalf("misrouted event: %+v", e)
				}
			}
		})
	}
}

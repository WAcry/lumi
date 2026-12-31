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
	for _, action := range []string{"finish", "interrupt", "stop", "wait", "v1", "v1Resume", "cancelApproval", "followup"} {
		t.Run(action, func(t *testing.T) {
			wait := action == "wait" || action == "interrupt" || action == "cancelApproval"
			v1 := action == "v1" || action == "v1Resume"
			nextCall := make(chan object)
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			running := make(chan context.Context, 1)
			release := make(chan struct{})
			followup := make(chan struct{})
			started := make(chan struct{})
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
				// The child's final message can follow the close_agent output.
				if action == "v1Resume" && len(req.Input) > 1 && strings.Contains(string(last.Content), "<subagent_notification>") {
					last = req.Input[len(req.Input)-2]
				}
				text := "PARENT_TEXT"
				switch {
				case n == 1:
					if v1 {
						return object{"type": "function_call", "call_id": "spawn", "namespace": "multi_agent_v1", "name": "spawn_agent", "arguments": `{"fork_context":false,"message":"LUMI_CHILD"}`}
					}
					return object{"type": "function_call", "call_id": "spawn", "namespace": "agents", "name": "spawn_agent", "arguments": `{"fork_turns":"none","task_name":"worker","message":"LUMI_CHILD"}`}
				case action == "v1Resume" && (last.CallID == "spawn" || last.CallID == "close_agent"):
					select {
					case call := <-nextCall:
						return call
					case <-ctx.Done():
						return nil
					}
				case last.CallID == "spawn":
					if action == "followup" {
						select {
						case <-ctx.Done():
							return nil
						case <-followup:
							return object{"type": "function_call", "call_id": "more", "namespace": "agents", "name": "followup_task", "arguments": `{"target":"worker","message":"LUMI_MORE"}`}
						}
					}
					if wait {
						return object{"type": "function_call", "call_id": "wait", "name": "wait_agent", "namespace": "agents", "arguments": "{}"}
					}
				case last.CallID == "more" || strings.Contains(string(last.Content), "LUMI_MORE"):
					if last.CallID != "more" {
						running <- request
						close(started)
					}
					select {
					case <-request.Done():
					case <-ctx.Done():
					}
					return nil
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
			if v1 {
				spec.Settings.Model = "gpt-5.6-luna"
			} else {
				spec.Instance.Args = append(spec.Instance.Args, "features.multi_agent_v2.enabled=true", `features.multi_agent_v2.tool_namespace="agents"`, "features.multi_agent_v2.max_concurrent_threads_per_session=33")
			}
			// Keep the shared server alive so closing the parent alone cannot stop a child.
			a := New()
			other := openSession(t, ctx, a, spec)
			const idle = 300 * time.Millisecond
			r := adaptertest.StartWithIdleUnload(t, a, spec, "SPAWN", idle)
			wantState := ledger.Idle
			if wait || action == "followup" || action == "v1Resume" {
				wantState = ledger.Running
			}
			thread, s := r.Wait(func(th bus.Thread) bool { return len(th.Requests) == 1 && th.State == wantState })
			q := thread.Requests[0]
			if q.Kind != core.RequestPermission || !strings.Contains(q.Title, "echo LUMI_TEST") {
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
			if state, live, _ := r.Lookup(r.ID); state.State != wantState || state.Turn != 1 || !state.Loaded || live != s || len(state.Requests) != 0 || !s.(core.BackgroundWork).Busy() {
				t.Fatal(state)
			}
			if action == "stop" || action == "interrupt" {
				r.CancelChild(action == "stop", child)
			} else if action == "followup" {
				close(release)
				r.Wait(func(th bus.Thread) bool { return !s.(core.BackgroundWork).Busy() })
				// Release the parent's tool call after Stop has selected its
				// targets. The child start must arrive during the interrupt RPC.
				if err := other.do(ctx, func(p *process) error {
					send := p.writeJSON
					p.writeJSON = func(msg any) error {
						if msg.(object)["method"] == "turn/interrupt" {
							p.writeJSON = send
							close(followup)
							select {
							case <-started:
							case <-ctx.Done():
								return ctx.Err()
							}
						}
						return send(msg)
					}
					return nil
				}); err != nil {
					t.Fatal(err)
				}
				if err := r.Stop(bus.User, r.ID, "", ""); err != nil {
					t.Fatal(err)
				}
				select {
				case child = <-running:
				case <-ctx.Done():
					t.Fatal("followup did not start")
				}
				select {
				case <-child.Done():
				case <-ctx.Done():
					t.Fatal("followup survived stop")
				}
			} else {
				close(release)
				if action == "v1Resume" {
					resumeIdleChild(t, ctx, r, s.(*session), nextCall)
				}
				_, live := r.Wait(func(th bus.Thread) bool {
					return th.Turn == 1 && th.State == ledger.Idle && !s.(core.BackgroundWork).Busy()
				})
				if live != s {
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
				if v1 {
					want = []string{"Spawn agent"}
					if action == "v1Resume" {
						want = append(want, "Close agent", "Resume agent")
					}
				}
				if action == "wait" {
					want = append(want, "Wait for agents")
				}
				if !slices.Equal(titles, want) || !slices.Equal(messages, []string{"PARENT_TEXT"}) || !slices.Equal(results, messages) {
					t.Fatalf("tools %q, messages %q, results %q", titles, messages, results)
				}
				body := r.CheckAgent("CHILD_TEXT")
				if strings.Count(body, "LUMI_CHILD") != 1 {
					t.Fatalf("expected the actual assignment once: %s", body)
				}
				r.Wait(func(th bus.Thread) bool { return !th.Loaded })
				// Unsubscribe returns before eviction finishes. Keep the
				// sibling alive until both parent and child have gone.
				for {
					var loaded struct{ Data []string }
					if err := other.do(ctx, func(p *process) error {
						return p.call(ctx, "thread/loaded/list", object{}, &loaded)
					}); err != nil {
						t.Fatal(err)
					}
					if slices.Equal(loaded.Data, []string{other.NativeID()}) {
						break
					}
					select {
					case <-ctx.Done():
						t.Fatal("threads still loaded", loaded.Data)
					case <-time.After(50 * time.Millisecond):
					}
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

func resumeIdleChild(t *testing.T, ctx context.Context, r *adaptertest.Thread, s *session, calls chan<- object) {
	t.Helper()
	r.Wait(func(bus.Thread) bool { return !s.Busy() })
	owned := func() string {
		var id string
		if err := s.do(ctx, func(*process) error {
			for child := range s.children {
				id = child
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return id
	}
	id := owned()
	if id == "" {
		t.Fatal("missing finished V1 child")
	}
	call := func(name, field string) {
		select {
		case calls <- object{"type": "function_call", "call_id": name, "namespace": "multi_agent_v1", "name": name, "arguments": fmt.Sprintf(`{%q:%q}`, field, id)}:
		case <-ctx.Done():
			t.Fatal(name, ctx.Err())
		}
	}
	call("close_agent", "target")
	r.Wait(func(bus.Thread) bool { return owned() == "" }) // notLoaded
	call("resume_agent", "id")
	r.Wait(func(th bus.Thread) bool { return th.State == ledger.Idle })
	if owned() != id || s.Busy() {
		t.Fatal("resume did not restore idle ownership", id)
	}
}

func TestCLIStopTwoChildren(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	running := make(chan context.Context, 2)
	spec, _ := responsesEndpoint(t, func(request context.Context, n int, body string) object {
		var req struct {
			Input []struct {
				CallID  string `json:"call_id"`
				Content json.RawMessage
			}
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil || len(req.Input) == 0 {
			t.Errorf("missing input: %v", err)
			return nil
		}
		last := req.Input[len(req.Input)-1]
		switch {
		case n == 1 || last.CallID == "one":
			name := "one"
			if n != 1 {
				name = "two"
			}
			return object{"type": "function_call", "call_id": name, "namespace": "agents", "name": "spawn_agent",
				"arguments": fmt.Sprintf(`{"fork_turns":"none","task_name":%q,"message":"LUMI_CHILD"}`, name)}
		case last.CallID == "two":
			return object{"type": "function_call", "call_id": "wait", "namespace": "agents", "name": "wait_agent", "arguments": "{}"}
		case strings.Contains(string(last.Content), "LUMI_CHILD"):
			running <- request
			select {
			case <-request.Done():
			case <-ctx.Done():
			}
		}
		return nil
	})
	spec.Instance.Args = append(spec.Instance.Args, "features.multi_agent_v2.enabled=true", `features.multi_agent_v2.tool_namespace="agents"`, "features.multi_agent_v2.max_concurrent_threads_per_session=33")
	a := New()
	other := openSession(t, ctx, a, spec)
	r := adaptertest.Start(t, a, spec, "SPAWN")
	var children [2]context.Context
	for i := range children {
		select {
		case children[i] = <-running:
		case <-ctx.Done():
			t.Fatal("missing child", i)
		}
	}
	if err := r.Stop(bus.User, r.ID, "", ""); err != nil {
		t.Fatal(err)
	}
	for i, child := range children {
		select {
		case <-child.Done():
		case <-ctx.Done():
			t.Fatal("child survived stop", i)
		}
	}
	if err := other.do(ctx, func(p *process) error {
		return p.call(ctx, "thread/loaded/list", object{}, nil)
	}); err != nil {
		t.Fatal("sibling lost the app-server", err)
	}
}

// A nested V2 agent's assignment lives on its immediate parent's rollout.
// The follow-up arrives in the existing worker rather than a third transcript.
func TestCLINestedAgentHistory(t *testing.T) {
	spec, _ := responsesServer(t, func(n int, body string) object {
		var req struct {
			Input []struct {
				CallID  string `json:"call_id"`
				Content json.RawMessage
			}
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil || len(req.Input) == 0 {
			t.Errorf("missing input: %v", err)
			return nil
		}
		last := req.Input[len(req.Input)-1]
		prompt := string(last.Content)
		text := "OWNER_RESULT"
		spawn := func(name, task string) object {
			return object{"type": "function_call", "call_id": name, "namespace": "agents", "name": "spawn_agent",
				"arguments": fmt.Sprintf(`{"fork_turns":"none","task_name":%q,"message":%q}`, name, task)}
		}
		switch {
		case n == 1:
			return spawn("worker", "CHECK_PACKET")
		case strings.Contains(prompt, "CHECK_PACKET"):
			return spawn("verifier", "READ_PROOF")
		case strings.Contains(prompt, "READ_PROOF"):
			text = "PROOF_OK"
		case last.CallID == "verifier":
			text = "WORKER_RESULT"
		case strings.Contains(prompt, "SECOND_REVIEW"):
			return object{"type": "function_call", "call_id": "again", "namespace": "agents", "name": "followup_task",
				"arguments": `{"target":"worker","message":"VERIFY_FOLLOWUP"}`}
		case strings.Contains(prompt, "VERIFY_FOLLOWUP"):
			text = "FOLLOWUP_RESULT"
		}
		return object{"type": "message", "id": fmt.Sprint("answer", n), "role": "assistant", "content": []object{{"type": "output_text", "text": text}}}
	})
	spec.Instance.Args = append(spec.Instance.Args, "features.multi_agent_v2.enabled=true", `features.multi_agent_v2.tool_namespace="agents"`, "features.multi_agent_v2.max_concurrent_threads_per_session=33", "agents.max_depth=3")
	r := adaptertest.Start(t, New(), spec, "BEGIN_REVIEW")
	check := func(turn int) {
		t.Helper()
		r.Wait(func(th bus.Thread) bool {
			if th.State != ledger.Idle || th.Turn != turn || th.ActiveAgents != 0 {
				return false
			}
			turns := 0
			for _, agent := range r.Index().Threads {
				if agent.NativeAgent && agent.Parent == r.ID && agent.State == ledger.Idle {
					turns += agent.Turn
				}
			}
			return turns >= turn+1
		})
		ids := map[string]core.ThreadID{}
		for _, agent := range r.Index().Threads {
			if agent.NativeAgent {
				if ids[agent.Name] != "" || agent.Parent != r.ID {
					t.Fatalf("unexpected agent %+v", agent)
				}
				ids[agent.Name] = agent.ID
			}
		}
		worker, verifier := ids["worker"], ids["worker/verifier"]
		if len(ids) != 2 || worker == "" || verifier == "" {
			t.Fatal(ids)
		}
		verify := func(id, from core.ThreadID, task, answer string) {
			t.Helper()
			body, err := r.Read(bus.Read{Thread: id, Limit: 1})
			if err != nil {
				t.Fatal(err)
			}
			expected := fmt.Sprintf("From %s: %s", from, task)
			if strings.Count(body, task) != 1 || strings.Count(body, answer) != 1 || !strings.Contains(body, expected) ||
				strings.Index(body, expected) > strings.Index(body, answer) || strings.Count(body, "From ") != 1 {
				t.Fatalf("expected %q then %q in last turn: %s", expected, answer, body)
			}
		}
		verify(verifier, worker, "READ_PROOF", "PROOF_OK")
		if turn == 1 {
			verify(worker, r.ID, "CHECK_PACKET", "WORKER_RESULT")
		} else {
			verify(worker, r.ID, "VERIFY_FOLLOWUP", "FOLLOWUP_RESULT")
		}
	}
	check(1)
	r.Say("SECOND_REVIEW")
	check(2)
}

// V1 reports both sides of a send_input on independent streams. Exercise
// a nested sender so mistaking the root for the actual sender is visible.
func TestCLINestedAgentSendInput(t *testing.T) {
	target := make(chan string, 1)
	spec, _ := responsesEndpoint(t, func(ctx context.Context, n int, body string) object {
		var req struct {
			Input []struct {
				CallID  string `json:"call_id"`
				Content json.RawMessage
			}
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil || len(req.Input) == 0 {
			t.Errorf("missing input: %v", err)
			return nil
		}
		last := req.Input[len(req.Input)-1]
		if strings.Contains(string(last.Content), "<subagent_notification>") && len(req.Input) > 1 {
			last = req.Input[len(req.Input)-2]
		}
		prompt, text := string(last.Content), "OWNER_DONE"
		call := func(id, name, args string) object {
			return object{"type": "function_call", "call_id": id, "namespace": "multi_agent_v1", "name": name, "arguments": args}
		}
		switch {
		case n == 1:
			return call("worker", "spawn_agent", `{"fork_context":false,"message":"COORDINATE_TEST"}`)
		case strings.Contains(prompt, "COORDINATE_TEST"):
			return call("verifier", "spawn_agent", `{"fork_context":false,"message":"FIRST_CHECK"}`)
		case strings.Contains(prompt, "FIRST_CHECK"):
			text = "FIRST_OK"
		case last.CallID == "verifier":
			select {
			case id := <-target:
				return call("followup", "send_input", fmt.Sprintf(`{"target":%q,"message":"SECOND_CHECK"}`, id))
			case <-ctx.Done():
			case <-t.Context().Done():
			}
		case strings.Contains(prompt, "SECOND_CHECK"):
			text = "SECOND_OK"
		case last.CallID == "followup":
			text = "WORKER_DONE"
		}
		return object{"type": "message", "id": fmt.Sprint("response", n), "role": "assistant", "content": []object{{"type": "output_text", "text": text}}}
	})
	spec.Settings.Model = "gpt-5.6-luna"
	spec.Instance.Args = append(spec.Instance.Args, "agents.max_depth=3")
	r := adaptertest.Start(t, New(), spec, "BEGIN")
	var worker, verifier bus.Thread
	r.Wait(func(bus.Thread) bool {
		worker, verifier = bus.Thread{}, bus.Thread{}
		for _, row := range r.Index().Threads {
			if !row.NativeAgent {
				continue
			}
			agent, _, err := r.Lookup(row.ID)
			if err != nil {
				t.Fatal(err)
			}
			if agent.State == ledger.Idle {
				verifier = agent
			} else if agent.State == ledger.Running {
				worker = agent
			}
		}
		return worker.ID != "" && verifier.ID != ""
	})
	target <- verifier.NativeID
	r.Wait(func(th bus.Thread) bool {
		v, _, _ := r.Lookup(verifier.ID)
		return th.State == ledger.Idle && th.ActiveAgents == 0 && v.Turn == 2
	})
	body, err := r.Read(bus.Read{Thread: verifier.ID, Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	for _, check := range []string{"FIRST", "SECOND"} {
		input := fmt.Sprintf("From %s: %s_CHECK", worker.ID, check)
		if strings.Count(body, check+"_CHECK") != 1 || strings.Count(body, input) != 1 ||
			strings.Index(body, input) >= strings.Index(body, check+"_OK") {
			t.Fatalf("want one %q followed by result: %s", input, body)
		}
	}
}

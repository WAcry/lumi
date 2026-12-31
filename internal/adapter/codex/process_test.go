package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

func TestSteerOnlyIntoExpectedTurn(t *testing.T) {
	s := testSession()
	i := s.instance
	i.ops = make(chan func())
	s.spec.Settings.Permission, s.effective.Permission = core.PermissionFull, core.PermissionFull
	p := &process{wire: make(chan packet, 1)}
	i.proc = p
	var calls []object
	p.writeJSON = func(msg any) error {
		m := msg.(object)
		calls = append(calls, m)
		refused := packet{ID: json.RawMessage(fmt.Sprint(m["id"]))}
		refused.Error = new(struct {
			Code    int
			Message string
		})
		refused.Error.Code, refused.Error.Message = -32600, "no active turn to steer"
		p.wire <- refused
		return nil
	}
	in := core.Input{Origin: core.OriginUser, Steer: true, ExpectedTurn: "a", Settings: s.spec.Settings, Text: "continue"}
	busy := func() {
		t.Helper()
		go func() { (<-i.ops)() }()
		if err := s.Submit(t.Context(), in); !errors.Is(err, core.ErrBusy) {
			t.Fatalf("steer %+v: %v", in, err)
		}
	}
	busy() // turn has already ended
	feed(s, "turn/started", `"turn":{"id":"b"}`)
	busy() // active, but a different turn
	in.ExpectedTurn = "b"
	in.Settings.Permission = core.PermissionAsk
	busy()
	in.Origin = core.OriginAgent
	busy()
	in.Settings.Permission = core.PermissionFull
	s.effective.Permission = core.PermissionAsk
	busy()
	s.effective.Permission = core.PermissionFull
	in.Origin = core.OriginUser
	busy() // the active turn closed on the server before the RPC
	if len(calls) != 1 || calls[0]["method"] != "turn/steer" || calls[0]["params"].(object)["expectedTurnId"] != "b" || len(s.inputs) != 0 {
		t.Fatalf("unexpected submissions: %+v", calls)
	}
}

func TestCloseInterruptBatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := testSession()
		feed(s, "turn/started", `"turn":{"id":"parent"}`)
		s.children["slow"] = childTurn{id: "a", active: true}
		s.children["done"] = childTurn{id: "b", active: true}
		s.children["idle"] = childTurn{id: "c"}
		i := s.instance
		i.sessions["other"] = &session{}
		i.ops = make(chan func())
		p := &process{wire: make(chan packet, 4)}
		i.proc = p
		unsubscribed := map[string]bool{}
		requests := map[string]packet{}
		p.writeJSON = func(msg any) error {
			m := msg.(object)
			reply := packet{ID: json.RawMessage(fmt.Sprint(m["id"])), Result: json.RawMessage(`{}`)}
			id := m["params"].(object)["threadId"].(string)
			if m["method"] == "thread/unsubscribe" {
				unsubscribed[id] = true
				p.wire <- reply
				return nil
			}
			requests[id] = reply
			if len(requests) == 3 {
				// No reply until all interrupts have reached the server.
				// Respond out of order and leave one child unconfirmed.
				done := requests["done"]
				done.Error = new(struct {
					Code    int
					Message string
				})
				done.Error.Message = "no active turn to interrupt"
				p.wire <- done
				p.wire <- requests["s"]
			}
			return nil
		}
		go func() { (<-i.ops)() }()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		err := s.Close(ctx)
		if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "slow") ||
			strings.Contains(err.Error(), "done") || len(requests) != 3 || requests["idle"].ID != nil ||
			!reflect.DeepEqual(unsubscribed, map[string]bool{"s": true, "slow": true, "done": true, "idle": true}) {
			t.Fatal(err, unsubscribed, requests)
		}
	})
}

func TestStopDuringFollowup(t *testing.T) {
	for _, when := range []string{"interrupt", "unsubscribe", "timeout"} {
		t.Run(when, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := testSession()
				feed(s, "turn/started", `"turn":{"id":"parent"}`)
				feedThread(s, "child", "turn/started", `"turn":{"id":"first","rootTurnId":"parent"}`)
				feedThread(s, "child", "turn/completed", `"turn":{"id":"first"}`)
				feed(s, "item/started", `"item":{"type":"collabAgentToolCall","tool":"followupTask","receiverThreadIds":["child"]}`)
				i := s.instance
				i.sessions["other"] = &session{}
				i.ops = make(chan func())
				p := &process{wire: make(chan packet, 8)}
				i.proc = p
				var interrupts []string
				p.writeJSON = func(msg any) error {
					m := msg.(object)
					params := m["params"].(object)
					if m["method"] == "turn/interrupt" {
						interrupts = append(interrupts, params["threadId"].(string)+"/"+params["turnId"].(string))
						if when == "timeout" && params["threadId"] == "child" {
							return nil
						}
					}
					if params["threadId"] == "s" && (m["method"] == "thread/unsubscribe") == (when == "unsubscribe") {
						p.wire <- packet{Method: "turn/started", Params: json.RawMessage(`{"threadId":"other","turn":{"id":"sibling"}}`)}
						p.wire <- packet{Method: "turn/started", Params: json.RawMessage(`{"threadId":"child","turn":{"id":"next","rootTurnId":"parent"}}`)}
					}
					p.wire <- packet{ID: json.RawMessage(fmt.Sprint(m["id"])), Result: json.RawMessage(`{}`)}
					return nil
				}
				go func() { (<-i.ops)() }()
				ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				err := s.Close(ctx)
				if when == "timeout" {
					if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "child") {
						t.Fatal(err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
				if strings.Join(interrupts, ",") != "s/parent,child/next" || len(p.queue) != 1 ||
					!strings.Contains(string(p.queue[0].Params), "sibling") || i.sessions["other"] == nil {
					t.Fatal(interrupts, p.queue, i.sessions)
				}
			})
		})
	}
}

func TestInterruptWithdrawsChildRequestBeforeParentEnds(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"parent"}`)
	next(t, s, core.EvTurnStarted)
	s.children["child"] = childTurn{id: "first", active: true}
	s.requests["1"] = &request{id: "approval", ThreadID: "child", TurnID: "first"}
	s.requests["2"] = &request{id: "other", ThreadID: "child", TurnID: "other"}
	p := &process{wire: make(chan packet, 3)}
	p.writeJSON = func(msg any) error {
		m := msg.(object)
		if m["params"].(object)["threadId"] == "s" {
			p.wire <- packet{Method: "turn/completed", Params: json.RawMessage(`{"threadId":"s","turn":{"id":"parent","status":"interrupted"}}`)}
		}
		p.wire <- packet{ID: json.RawMessage(fmt.Sprint(m["id"])), Result: json.RawMessage(`{}`)}
		return nil
	}
	if err := s.stop(t.Context(), p, false); err != nil {
		t.Fatal(err)
	}
	withdrawn := next(t, s, core.EvRequestResolved)
	if withdrawn.Request.ID != "approval" || withdrawn.Resolution != nil || s.requests["2"] == nil {
		t.Fatal(withdrawn, s.requests)
	}
	next(t, s, core.EvTurnCompleted)
}

func TestInterruptDuringSecondBatch(t *testing.T) {
	s := testSession()
	feed(s, "turn/started", `"turn":{"id":"parent"}`)
	p := &process{wire: make(chan packet, 2)}
	var interrupts []string
	p.writeJSON = func(msg any) error {
		m := msg.(object)
		params := m["params"].(object)
		id := params["threadId"].(string)
		interrupts = append(interrupts, id+"/"+params["turnId"].(string))
		switch id {
		case "s":
			p.wire <- packet{Method: "turn/started", Params: json.RawMessage(`{"threadId":"child","turn":{"id":"first","rootTurnId":"parent"}}`)}
		case "child":
			p.wire <- packet{Method: "turn/started", Params: json.RawMessage(`{"threadId":"nested","turn":{"id":"second","rootTurnId":"parent"}}`)}
		}
		p.wire <- packet{ID: json.RawMessage(fmt.Sprint(m["id"])), Result: json.RawMessage(`{}`)}
		return nil
	}
	if err := s.stop(t.Context(), p, false); err != nil || strings.Join(interrupts, ",") != "s/parent,child/first,nested/second" {
		t.Fatal(err, interrupts)
	}
}

func TestInterruptIdleChild(t *testing.T) {
	s := testSession()
	s.children["child"] = childTurn{id: "a", active: true}
	s.updateBusy()
	p := &process{wire: make(chan packet, 1), writeJSON: func(any) error { return nil }}
	var reply packet
	if err := json.Unmarshal([]byte(`{"id":1,"error":{"message":"no active turn to interrupt"}}`), &reply); err != nil {
		t.Fatal(err)
	}
	p.wire <- reply
	if err := s.stop(t.Context(), p, false); err != nil || s.Busy() || s.instance.owner("child", "") != s {
		t.Fatal(err, s.children)
	}
}

func TestCloseAndResumeOnBusyInstance(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := testSession()
		s.spec.Settings = core.Settings{Model: "luna", Effort: "low", Permission: core.PermissionAsk}
		i := s.instance
		i.sessions["other"] = &session{}
		i.ops = make(chan func())
		var calls []string
		i.proc = &process{wire: make(chan packet, 3), writeJSON: func(msg any) error {
			calls = append(calls, msg.(object)["method"].(string))
			return nil
		}}
		i.proc.wire <- packet{ID: json.RawMessage("1"), Result: json.RawMessage(`{}`)}
		closing := packet{ID: json.RawMessage("2")}
		closing.Error = new(struct {
			Code    int
			Message string
		})
		closing.Error.Message = "thread s is closing; retry thread/resume after the thread is closed"
		i.proc.wire <- closing
		i.proc.wire <- packet{ID: json.RawMessage("3"), Result: json.RawMessage(`{"thread":{"id":"s"}}`)}
		go func() {
			time.Sleep(6 * time.Second) // a sibling is using the server
			for range 3 {
				(<-i.ops)()
			}
		}()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		if err := s.Close(ctx); err != nil {
			t.Fatal(err)
		}
		a := &adapter{instances: map[string]*instance{"": i}}
		if _, err := a.Open(t.Context(), s.spec); err != nil {
			t.Fatal(err)
		}
		if strings.Join(calls, ",") != "thread/unsubscribe,thread/resume,thread/resume" {
			t.Fatal(calls)
		}
	})
}

func TestOpenSettings(t *testing.T) {
	for _, resume := range []bool{false, true} {
		s := testSession()
		s.spec.MCPURL = "http://localhost/test"
		s.spec.Instructions = "Sent on turn/start"
		config := object{"thread_unload_delay_secs": float64(0), "mcp_servers.lumi.url": s.spec.MCPURL, "mcp_servers.lumi.default_tools_approval_mode": "approve"}
		want := object{"config": config}
		method := "thread/start"
		if resume {
			s.spec.Settings = core.Settings{Model: "luna", Effort: "low", Permission: core.PermissionAsk}
			config["model_reasoning_effort"] = "low"
			method = "thread/resume"
			want["model"], want["permissions"], want["approvalPolicy"], want["approvalsReviewer"] = "luna", ":read-only", "on-request", "user"
			want["threadId"], want["excludeTurns"] = "s", true
		} else {
			s.spec.NativeID = ""
			s.spec.Settings.Model, s.spec.Cwd = "luna", "/work"
			want["model"], want["cwd"] = s.spec.Settings.Model, s.spec.Cwd
		}
		in := &bytes.Buffer{}
		p := &process{writeJSON: json.NewEncoder(in).Encode, wire: make(chan packet, 2)}
		s.instance.proc = p
		if resume {
			p.queue = append(p.queue, packet{Method: "thread/closed", Params: json.RawMessage(`{"threadId":"s"}`)})
		}
		p.wire <- packet{Method: "turn/started", Params: json.RawMessage(`{"threadId":"s","turn":{"id":"goal"}}`)}
		p.wire <- packet{ID: json.RawMessage("1"), Result: json.RawMessage(`{"thread":{"id":"s"}}`)}
		if err := s.open(t.Context()); err != nil {
			t.Fatal(err)
		}
		var sent struct {
			Method string
			Params object
		}
		if err := json.Unmarshal(in.Bytes(), &sent); err != nil || sent.Method != method || !reflect.DeepEqual(sent.Params, want) {
			t.Fatalf("unexpected overrides: %s (%v)", in, err)
		}
		next(t, s, core.EvReady)
		if s.NativeID() != "s" || len(p.queue) != 1 {
			t.Fatal("missing id or lost interleaved notification")
		}
		s.instance.dispatch(p.queue[0])
		s.notify("item/started", notification{TurnID: "goal", Item: item{Type: "reasoning"}})
		if e := next(t, s, core.EvTurnStarted); e.Origin != core.OriginSelf {
			t.Fatal(e)
		}
	}
}

func TestContainsOnlyInputs(t *testing.T) {
	id := core.NewMessageID()
	output, _ := json.Marshal("<lumi-message id=\"" + string(id) + "\">")
	for _, tc := range []struct {
		item item
		want bool
	}{
		{item{Type: "functionCallOutput", Kind: "delegation", Namespace: "lumi", Output: output}, true},
		{item{Type: "functionCallOutput", Namespace: "other", Output: output}, false},
		{item{Type: "userMessage", ClientID: string(core.NewMessageID()) + "," + string(id)}, true},
		{item{Type: "agentMessage", Text: string(id)}, false},
		{item{Type: "commandExecution", AggregatedOutput: string(id)}, false},
	} {
		if got := tc.item.contains(id); got != tc.want {
			t.Fatalf("%s: got %v", tc.item.Type, got)
		}
	}
}

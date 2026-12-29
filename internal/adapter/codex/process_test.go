package codex

import (
	"bytes"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

type inputPipe struct{ bytes.Buffer }

func (*inputPipe) Close() error { return nil }

func TestOpenSettings(t *testing.T) {
	for _, resume := range []bool{false, true} {
		s := testSession()
		s.spec.MCPURL = "http://localhost/test"
		s.spec.Instructions = "Already on the MCP server"
		config := object{"mcp_servers.lumi.url": s.spec.MCPURL, "mcp_servers.lumi.default_tools_approval_mode": "approve"}
		want := object{"config": config}
		method := "thread/start"
		if resume {
			s.instance.cfg.KeepNativeSubagents = true
			method = "thread/resume"
			want["threadId"], want["excludeTurns"] = "s", true
		} else {
			s.spec.NativeID = ""
			s.spec.Settings.Model, s.spec.Cwd = "luna", "/work"
			want["model"], want["cwd"] = s.spec.Settings.Model, s.spec.Cwd
			config["features.multi_agent_v2"], config["agents.enabled"] = false, false
		}
		in := &inputPipe{}
		p := &process{stdin: in, wire: make(chan packet, 2)}
		s.instance.proc = p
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

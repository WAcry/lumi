package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/gorilla/websocket"
)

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
		s.spec.Instructions = "Already on the MCP server"
		config := object{"thread_unload_delay_secs": float64(0), "mcp_servers.lumi.url": s.spec.MCPURL, "mcp_servers.lumi.default_tools_approval_mode": "approve"}
		want := object{"config": config}
		method := "thread/start"
		if resume {
			s.instance.cfg.KeepNativeSubagents = true
			s.spec.Settings = core.Settings{Model: "luna", Effort: "low", Permission: core.PermissionAsk}
			config["model_reasoning_effort"] = "low"
			method = "thread/resume"
			want["model"], want["permissions"], want["approvalPolicy"], want["approvalsReviewer"] = "luna", ":read-only", "on-request", "user"
			want["threadId"], want["excludeTurns"] = "s", true
		} else {
			s.spec.NativeID = ""
			s.spec.Settings.Model, s.spec.Cwd = "luna", "/work"
			want["model"], want["cwd"] = s.spec.Settings.Model, s.spec.Cwd
			config["features.multi_agent_v2"], config["agents.enabled"] = false, false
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

func TestPrivateSocket(t *testing.T) {
	home := t.TempDir()
	path, err := socketPath(home)
	if err != nil || filepath.Dir(path) != filepath.Join(home, "run") || !strings.HasSuffix(path, ".sock") {
		t.Fatal(path, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Dir(path))
		if err != nil || info.Mode().Perm() != 0700 {
			t.Fatal(info, err)
		}
	}
	if _, err := socketPath(""); err == nil {
		t.Fatal("missing home accepted")
	}
	if _, err := socketPath(filepath.Join(home, strings.Repeat("长", 36))); err == nil || !strings.Contains(err.Error(), "socket path too long") {
		t.Fatal(err)
	}
}

func TestFragmentedRPC(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ws")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	payload := strings.Repeat("世", 10000)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Sec-WebSocket-Extensions") != "" || r.Header.Get("x-codex-websocket-compression") != "" {
			t.Error("compression negotiated")
		}
		u := websocket.Upgrader{WriteBufferSize: 256}
		ws, err := u.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer ws.Close()
		writer, err := ws.NextWriter(websocket.TextMessage)
		if err != nil {
			t.Error(err)
			return
		}
		data, _ := json.Marshal(object{"method": payload})
		for len(data) > 0 {
			n := min(100, len(data))
			if _, err := writer.Write(data[:n]); err != nil {
				t.Error(err)
				return
			}
			data = data[n:]
		}
		if err := writer.Close(); err != nil {
			t.Error(err)
		}
	})}
	go server.Serve(ln)
	defer server.Close()
	conn, err := dial(t.Context(), path, "/")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	p := &process{conn: conn, wire: make(chan packet, 1)}
	p.read()
	if msg := <-p.wire; msg.Method != payload {
		t.Fatal("fragmented message lost", p.err)
	}
}

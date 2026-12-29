//go:build e2e

package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Run a small stdio MCP server as an actual child of the app-server.
func TestStdioChild(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-2] != "--" {
		t.Skip("MCP subprocess")
	}
	f, err := os.OpenFile(os.Args[len(os.Args)-1], os.O_EXCL|os.O_WRONLY|os.O_CREATE, 0600)
	if err == nil {
		f.WriteString(strconv.Itoa(os.Getpid()))
		f.Close()
	}
	// Keep this child alive across stdin EOF. A dead app-server alone
	// must not be enough to make this test pass.
	server := mcp.NewServer(&mcp.Implementation{Name: "probe", Version: "1"}, nil)
	server.Run(t.Context(), &mcp.StdioTransport{})
	time.Sleep(time.Minute)
}

func TestHostDeath(t *testing.T) {
	if os.Getenv("LUMI_TEST_HOST") == "1" {
		var spec core.SessionSpec
		if err := json.NewDecoder(os.Stdin).Decode(&spec); err != nil {
			t.Fatal(err)
		}
		spec.Env = os.Environ()
		s := openSession(t, context.Background(), New(spec.StateDir), spec)
		submit(t, t.Context(), s, core.OriginUser, "host", false)
		expect(t, t.Context(), s, core.EvTurnCompleted)
		c := attach(t, s)
		c.wait("HOST_CONNECTED", true)
		if err := s.do(t.Context(), func(p *process) error {
			data := fmt.Appendf(nil, "%d %d", p.server.pid, s.term.current().proc.pid)
			return os.WriteFile(filepath.Join(spec.StateDir, "ready"), data, 0600)
		}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		t.Fatal("host not killed")
	}
	spec := isolatedSpec(t, func(int) object {
		return object{"type": "message", "id": "host", "role": "assistant", "content": []object{{"type": "output_text", "text": "HOST_CONNECTED"}}}
	})
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	pidPath := filepath.Join(spec.StateDir, "mcp.pid")
	spec.Instance.Args = append(spec.Instance.Args, fmt.Sprintf("mcp_servers.probe.command=%q", exe),
		fmt.Sprintf(`mcp_servers.probe.args=["-test.run=^TestStdioChild$","--",%q]`, pidPath))
	cmd := exec.Command(exe, "-test.run=^TestHostDeath$")
	cmd.Env = append(spec.Env, "LUMI_TEST_HOST=1")
	spec.Loopback, spec.Env = nil, nil
	data, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stdin = bytes.NewReader(data)
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { cmd.Wait(); close(done) }()
	defer func() { cmd.Process.Kill(); <-done }()
	var pids [3]int
	deadline := time.After(25 * time.Second)
	for {
		ready, _ := os.ReadFile(filepath.Join(spec.StateDir, "ready"))
		mcp, _ := os.ReadFile(pidPath)
		if _, err := fmt.Fscan(strings.NewReader(string(ready)+" "+string(mcp)), &pids[0], &pids[1], &pids[2]); err == nil {
			break
		}
		select {
		case <-done:
			t.Fatal("host exited early", output.String())
		case <-deadline:
			t.Fatalf("host not ready: %q, MCP %q", ready, mcp)
		case <-time.After(40 * time.Millisecond):
		}
	}
	for _, pid := range pids {
		if !running(pid) {
			t.Fatal("missing process before kill", pid, pids)
		}
	}
	start := time.Now()
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	for _, pid := range pids {
		for running(pid) {
			if time.Since(start) > 3*time.Second {
				t.Fatalf("PID %d of %v survived the host", pid, pids)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	t.Logf("app-server, TUI and MCP child %v gone after %s", pids, time.Since(start))
}

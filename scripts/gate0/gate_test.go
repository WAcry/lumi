//go:build gate

package gate0

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

const (
	original = "# Free shipping starts at 7351 cents, inclusive.\ndef free_shipping(cents):\n    return cents >= 7351\n"
	changed  = "# Free shipping starts at 7351 cents, inclusive.\ndef free_shipping(cents):\n    return cents > 7351\n"
	review   = "Use Lumi thread_spawn to delegate a review of the uncommitted change in this repo to one %s thread. " +
		"Have the reviewer run git diff, identify any regression and recommend a fix. Read-only. " +
		"Your only job is to delegate and then summarize its finding for me. " +
		"Include the exact affected input in cents and the fix in both reports. Keep each to one sentence."
	codex  = "Codex (model gpt-6-luna, effort low)"
	claude = "Claude Code (model haiku)"
)

func TestGate1(t *testing.T) {
	g := local(t, false)
	g.run("claude", "haiku", codex, false)
}

func TestGate2(t *testing.T) {
	t.Run("cheap", func(t *testing.T) {
		g := local(t, true)
		g.run("codex", "gpt-6-luna", claude, false)
	})
	t.Run("default", func(t *testing.T) {
		g := local(t, false)
		g.run("codex", "", claude, false)
	})
}

func TestGate3(t *testing.T) {
	g := local(t, false)
	g.run("claude", "haiku", codex, true)
}

type gate struct {
	*testing.T
	exe, home, repo, host string
	approved              string
	shutdown              func()
	daemon                *exec.Cmd
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func output(t *testing.T, c *exec.Cmd) string {
	t.Helper()
	data, err := c.Output()
	if err != nil {
		if e, ok := err.(*exec.ExitError); ok {
			t.Fatalf("%s: %v\n%s%s", c, err, e.Stderr, data)
		}
		t.Fatal(c, err)
	}
	return strings.TrimSpace(string(data))
}

func build(t *testing.T) *gate {
	g := &gate{T: t, home: t.TempDir(), exe: filepath.Join(t.TempDir(), "lumid.exe")}
	t.Setenv("LUMI_HOME", g.home)
	output(t, exec.Command("go", "build", "-o", g.exe, "../../cmd/lumid"))
	return g
}

func local(t *testing.T, low bool) *gate {
	g := build(t)
	g.repo = t.TempDir()
	git := func(args ...string) { output(t, exec.Command("git", append([]string{"-C", g.repo}, args...)...)) }
	git("init", "-q")
	file := filepath.Join(g.repo, "shipping.py")
	check(t, os.WriteFile(file, []byte(original), 0600))
	git("add", "shipping.py")
	git("-c", "user.name=Gate", "-c", "user.email=gate@example.org", "commit", "--no-gpg-sign", "-qm", "baseline")
	check(t, os.WriteFile(file, []byte(changed), 0600))
	if low {
		// The CLI has a model flag but no effort flag. Scope this to the cheap run.
		config := `{"instances":[{"id":"codex","harness":"codex","args":["model_reasoning_effort=low"]}]}`
		check(t, os.WriteFile(filepath.Join(g.home, "config.json"), []byte(config), 0600))
	}
	t.Cleanup(g.kill)
	g.start()
	return g
}

func (g *gate) cli(args ...string) string {
	g.Helper()
	if g.host != "" {
		args = append([]string{"--host", g.host}, args...)
	}
	ctx, cancel := context.WithTimeout(g.Context(), 30*time.Second)
	defer cancel()
	return output(g.T, exec.CommandContext(ctx, g.exe, args...))
}

func (g *gate) start() {
	g.daemon = exec.Command(g.exe, "serve")
	g.daemon.Dir = g.repo
	g.daemon.Stderr = os.Stderr
	check(g.T, g.daemon.Start())
	for range 100 {
		if data, err := exec.Command(g.exe, "status").Output(); err == nil {
			g.Logf("serve pid=%d %s", g.daemon.Process.Pid, data)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	g.Fatal("daemon did not start")
}

func (g *gate) kill() {
	if g.daemon == nil || g.daemon.Process == nil {
		return
	}
	pid := strconv.Itoa(g.daemon.Process.Pid)
	if runtime.GOOS == "windows" {
		data, err := exec.Command("taskkill", "/T", "/F", "/PID", pid).CombinedOutput()
		if err != nil {
			g.Errorf("taskkill %s: %v %s", pid, err, data)
			_ = g.daemon.Process.Kill()
		}
	} else {
		// Freeze the bus before its children die. Claude has a separate PTY session.
		_ = exec.Command("kill", "-STOP", pid).Run()
		_ = exec.Command("pkill", "-KILL", "-P", pid).Run()
		_ = g.daemon.Process.Kill()
	}
	_ = g.daemon.Wait()
	g.Log("killed process tree", pid)
	g.daemon = nil
}

func (g *gate) run(harness, model, reviewer string, crash bool) {
	args := []string{"new", "-C", g.repo, "-H", harness}
	if model != "" {
		args = append(args, "-m", model)
	}
	root := g.cli(append(args, fmt.Sprintf(review, reviewer))...)
	if !core.ThreadRef.MatchString(root) {
		g.Fatal(root)
	}
	killed := false
	last := ""
	deadline := time.Now().Add(3 * time.Minute)
	for ; time.Now().Before(deadline); time.Sleep(350 * time.Millisecond) {
		ls := g.cli("ls")
		if ls != last {
			g.Log("\n" + ls)
			last = ls
		}
		lines := strings.Split(ls, "\n")
		if strings.Contains(ls, "needs approval") {
			g.approve()
			continue
		}
		if strings.Contains(ls, "failed:") || strings.Contains(ls, "needs an answer") {
			g.Log(g.cli("inbox"))
			break
		}
		if crash && !killed && len(lines) == 2 && strings.Contains(lines[0], "waiting for") && strings.HasSuffix(lines[1], " running") {
			child := core.ThreadRef.FindString(lines[1])
			log := g.cli("log", child)
			if strings.Contains(log, "tool.completed") && !strings.Contains(log, "turn.completed") {
				g.Log("crashing during reviewer turn", child)
				g.kill()
				g.start()
				killed = true
			}
		}
		// Both can be idle during the 1.5s debounce before the reply.
		if strings.Count(ls, "  idle") == len(lines) &&
			(len(lines) == 1 || strings.Count(g.cli("log", root), "turn.completed") >= 2) {
			break
		}
	}
	if time.Now().After(deadline) {
		g.Error("timed out", g.cli("inbox"))
	}
	if crash && !killed {
		g.Error("missed crash window")
	}
	g.verify(root, harness, model, crash)
}

func (g *gate) approve() {
	inbox := g.cli("inbox")
	lines := strings.Split(inbox, "\n")
	for i, line := range lines {
		if !strings.Contains(line, "needs approval: ") || i+1 >= len(lines) {
			continue
		}
		id, detail, _ := strings.Cut(strings.TrimSpace(lines[i+1]), " ")
		// Trust stays in the inbox until the mod announces readiness.
		if id == g.approved {
			continue
		}
		g.Log(inbox)
		switch {
		case strings.HasSuffix(line, "Trust this folder?") && detail == g.repo:
		case strings.HasSuffix(line, "mcp__lumi__thread_spawn"):
		case strings.HasSuffix(line, "Bash: git diff"):
		default:
			g.Fatal("unexpected approval", line)
		}
		g.cli("allow", id)
		g.approved = id
		return
	}
}

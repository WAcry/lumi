//go:build gate

package gate0

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/proto"
)

const box = "ssh://lumi@127.0.0.1:2222"

// The sshbox doesn't accept arbitrary SendEnv variables. Use the CLI's
// LUMI_SSH hook to prefix the real SSH commands with the test home.
func TestMain(m *testing.M) {
	if dir := os.Getenv("GATE_SSH_HOME"); dir != "" && len(os.Args) > 2 && os.Args[1] == "-T" {
		args := os.Args[1:]
		args[len(args)-1] = "export LUMI_HOME=" + dir + " LUMI_FAKE=" + os.Getenv("GATE_SSH_FAKE") + "\n" + args[len(args)-1]
		cmd := exec.Command("ssh", args...)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		if err := cmd.Run(); err != nil {
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func ssh(command string) *exec.Cmd {
	return exec.Command("ssh", "-T", "-o", "BatchMode=yes", box, command)
}

func TestGate4(t *testing.T) {
	g := build(t)
	auth := output(t, ssh(`test -x ~/.local/bin/claude && test -x ~/.local/bin/codex || exit 1
~/.local/bin/claude auth status | grep -q '"loggedIn": true' || echo claude
~/.local/bin/codex login status >/dev/null 2>&1 || echo codex`))
	if auth != "" {
		t.Log("missing login:", auth)
		t.Setenv("GATE_SSH_FAKE", "1")
	}
	dir := output(t, ssh("mktemp -d /tmp/lumi-gate-XXXXXXXXXX"))
	if !regexp.MustCompile(`^/tmp/lumi-gate-[a-zA-Z0-9]{10}$`).MatchString(dir) {
		t.Fatal(dir)
	}
	t.Log("sshbox", dir)
	g.repo = dir + "/repo"
	home := dir + "/home"
	// Only ever signal the daemon whose executable is in this private directory.
	pid := "pgrep -f '^" + home + "/bin/" + regexp.QuoteMeta(proto.Version) + "/lumid serve$'"
	t.Cleanup(func() {
		output(t, ssh("p=$("+pid+"); if test -n \"$p\"; then kill $p; fi; rm -r -- "+dir))
	})
	exe, err := os.Executable()
	check(t, err)
	t.Setenv("LUMI_SSH", exe)
	t.Setenv("GATE_SSH_HOME", home)
	cmd := exec.Command("go", "build", "-o", filepath.Join(filepath.Dir(g.exe), "lumid-linux-amd64"), "../../cmd/lumid")
	cmd.Env = append(os.Environ(), "GOOS=linux", "GOARCH=amd64", "CGO_ENABLED=0")
	output(t, cmd)
	for _, want := range []string{"installed ", "already installed "} {
		got := g.cli("remote", "install", box)
		t.Log(got)
		if got != want+proto.Version {
			t.Fatal("expected", want+proto.Version)
		}
	}
	g.host = box
	output(t, ssh(fmt.Sprintf(`set -e
git init -q %s
cd %s
printf '%%s' '%s' > shipping.py
git add shipping.py
git -c user.name=Gate -c user.email=gate@example.org commit -qm baseline
printf '%%s' '%s' > shipping.py`, g.repo, g.repo, original, changed)))

	before := output(t, ssh("echo PATH=$PATH"))
	t.Log("non-login", before)
	t.Log(g.cli("status"))
	path := output(t, ssh("tr '\\0' '\\n' </proc/$("+pid+")/environ | grep '^PATH='"))
	t.Log("daemon", path)
	if strings.Contains(before, "/home/lumi/.local/bin") || !strings.Contains(path, "/home/lumi/.local/bin") {
		t.Fatal("expected ~/.local/bin only in login PATH")
	}
	g.shutdown = func() {
		// Let SQLite checkpoint the WAL before fetching the closed database.
		output(t, ssh("set -e; p=$("+pid+"); kill $p; for i in $(seq 1 150); do test -e /proc/$p/exe || exit 0; sleep .1; done; exit 1"))
		data, err := ssh("test ! -s " + home + "/lumi.db-wal && cat " + home + "/lumi.db").Output()
		check(t, err)
		check(t, os.WriteFile(filepath.Join(g.home, "lumi.db"), data, 0600))
	}
	if auth != "" {
		id := g.cli("new", "-H", "fake", "-C", g.repo, "sshbox echo")
		t.Log(g.cli("ls"))
		t.Log(g.cli("log", id))
		g.verify(id, "fake", "", false)
		t.Skip("real review blocked on sshbox login: " + auth)
	}
	g.run("claude", "haiku", codex, false)
}

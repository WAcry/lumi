// Package remote runs the system ssh client. User host aliases, proxies and
// authentication remain entirely under ssh's control.
package remote

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/WAcry/lumi/internal/proto"
)

func ssh(ctx context.Context, host, command string) (*exec.Cmd, error) {
	if host == "" || strings.HasPrefix(host, "-") {
		return nil, errors.New("invalid SSH host")
	}
	binary := os.Getenv("LUMI_SSH")
	if binary == "" {
		binary = "ssh"
	}
	cmd := exec.CommandContext(ctx, binary, "-T", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", host, command)
	cmd.Stderr = os.Stderr
	return cmd, nil
}

type tunnel struct {
	io.ReadCloser
	io.WriteCloser
	cmd *exec.Cmd
}

func (t *tunnel) Close() error {
	t.WriteCloser.Close()
	t.ReadCloser.Close()
	// A dead SSH path must not hold up the heartbeat timeout.
	t.cmd.Process.Kill()
	return t.cmd.Wait()
}

// Resolve the data directory on the remote machine, just as attach does.
const binDir = `"${LUMI_HOME:-$HOME/.lumi}/bin"`

// Select the newest installed numeric release. sort -V is absent on some Macs.
const latest = `for bin in ` + binDir + `/*/lumid; do
 if test -x "$bin"; then v=$(basename "$(dirname "$bin")"); printf '%s\n' "$v"; fi
done | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -t. -k1,1nr -k2,2nr -k3,3nr | head -n1`

func Dial(ctx context.Context, host string) (io.ReadWriteCloser, error) {
	command := `v=$(` + latest + `)
exec ` + binDir + `/"${v:-` + proto.Version + `}/lumid" attach`
	cmd, err := ssh(ctx, host, command)
	if err != nil {
		return nil, err
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, err
	}
	return &tunnel{out, in, cmd}, nil
}

func query(ctx context.Context, host, command string) (string, error) {
	cmd, err := ssh(ctx, host, command)
	if err != nil {
		return "", err
	}
	data, err := cmd.Output()
	return strings.TrimSpace(string(data)), err
}

func target(uname string) (string, error) {
	fields := strings.Fields(strings.ToLower(uname))
	if len(fields) != 2 {
		return "", errors.New("expected uname -sm output")
	}
	system, arch := fields[0], fields[1]
	switch system {
	case "linux", "darwin":
	default:
		return "", fmt.Errorf("unsupported SSH host %q", uname)
	}
	switch arch {
	case "x86_64", "amd64":
		arch = "amd64"
	case "aarch64", "arm64":
		arch = "arm64"
	default:
		return "", fmt.Errorf("unsupported SSH host %q", uname)
	}
	return "lumid-" + system + "-" + arch, nil
}
func newer(version string) bool {
	var a, b [3]int
	n, _ := fmt.Sscanf(version, "%d.%d.%d", &a[0], &a[1], &a[2])
	if n != 3 {
		return false
	}
	fmt.Sscanf(proto.Version, "%d.%d.%d", &b[0], &b[1], &b[2])
	for i := range a {
		if a[i] != b[i] {
			return a[i] > b[i]
		}
	}
	return false
}

const hash = `digest() {
 if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d ' ' -f1
 else shasum -a 256 "$1" | cut -d ' ' -f1; fi
}
`

func Install(ctx context.Context, host string) (string, error) {
	uname, err := query(ctx, host, "uname -sm")
	if err != nil {
		return "", err
	}
	name, err := target(uname)
	if err != nil {
		return "", err
	}
	version, err := query(ctx, host, latest)
	if err != nil {
		return "", err
	}
	if newer(version) {
		return "keeping newer lumid " + version, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	var file *os.File
	for _, dir := range []string{filepath.Dir(exe), filepath.Join(filepath.Dir(exe), "dist"), "dist"} {
		file, err = os.Open(filepath.Join(dir, name))
		if err == nil {
			break
		}
	}
	if err != nil {
		return "", fmt.Errorf("%w (build with go run ./scripts/dist)", err)
	}
	defer file.Close()
	h := sha256.New()
	if _, err = io.Copy(h, file); err != nil {
		return "", err
	}
	digest := fmt.Sprintf("%x", h.Sum(nil))
	dir := binDir + "/" + proto.Version
	existing, err := query(ctx, host, hash+"if test -x "+dir+"/lumid; then digest "+dir+"/lumid; fi")
	if err != nil {
		return "", err
	}
	if existing == digest {
		return "already installed " + proto.Version, nil
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	upload := hash + `set -eu
umask 077
mkdir -p ` + dir + `
cd ` + dir + `
cat > lumid.tmp
test "$(digest lumid.tmp)" = "` + digest + `" || { echo "lumid SHA-256 mismatch" >&2; exit 1; }
chmod 700 lumid.tmp
mv -f lumid.tmp lumid`
	cmd, err := ssh(ctx, host, upload)
	if err != nil {
		return "", err
	}
	cmd.Stdin = file
	if err = cmd.Run(); err != nil {
		return "", fmt.Errorf("upload or SHA-256 verification failed: %w", err)
	}
	return "installed " + proto.Version, nil
}

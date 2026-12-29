//go:build !windows

package daemon

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func listen(home string) (net.Listener, error) {
	path := filepath.Join(home, "lumid.sock")
	if st, err := os.Lstat(path); err == nil && st.Mode()&os.ModeSocket != 0 {
		conn, err := net.Dial("unix", path)
		if err == nil {
			conn.Close()
			return nil, errors.New("lumid is already running")
		}
		if errors.Is(err, syscall.ECONNREFUSED) {
			if err = os.Remove(path); err != nil {
				return nil, err
			}
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}
func dial(ctx context.Context, home string) (net.Conn, error) {
	return new(net.Dialer).DialContext(ctx, "unix", filepath.Join(home, "lumid.sock"))
}
func detached() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setsid: true} }

func attachConn(ctx context.Context, home string) (net.Conn, error) {
	if conn, err := dial(ctx, home); err == nil {
		return conn, nil
	}
	// SSH commands use a non-login shell. Load the user's PATH and other
	// settings once on startup, keeping shell output off the protocol stream.
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	shell, flags := os.Getenv("SHELL"), "-lic"
	if shell == "" {
		shell, flags = "/bin/sh", "-lc"
	}
	cmd := exec.CommandContext(ctx, shell, flags, `exec "$0" serve --detach`, exe)
	cmd.Env = append(os.Environ(), "LUMI_HOME="+home)
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("start lumid via %s: %w", shell, err)
	}
	return dial(ctx, home)
}

//go:build !windows

package daemon

import (
	"context"
	"errors"
	"net"
	"os"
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

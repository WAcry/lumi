package daemon

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func pipeName(home string, u *user.User) string {
	path := `\\.\pipe\lumid-` + filepath.Base(u.Username)
	// Isolate test and development homes from the user's normal daemon.
	dir, _ := os.UserHomeDir()
	if !strings.EqualFold(home, filepath.Join(dir, ".lumi")) {
		sum := sha256.Sum256([]byte(strings.ToLower(home)))
		path += fmt.Sprintf("-%x", sum[:8])
	}
	return path
}
func listen(home string) (net.Listener, error) {
	u, err := user.Current()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(pipeName(home, u), &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + u.Uid + ")", InputBufferSize: 65536, OutputBufferSize: 65536,
	})
}
func dial(ctx context.Context, home string) (net.Conn, error) {
	u, err := user.Current()
	if err != nil {
		return nil, err
	}
	return winio.DialPipeContext(ctx, pipeName(home, u))
}
func detached() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
}

func attachConn(ctx context.Context, home string) (net.Conn, error) {
	return Connect(ctx, home, true)
}

package codex

import (
	"context"
	"os/exec"
	"strconv"
	"time"
	"unsafe"

	"github.com/WAcry/lumi/internal/adapter/terminal"
	"github.com/gorilla/websocket"
	"golang.org/x/sys/windows"
)

// The only handle to each job belongs to lumid. TerminateProcess on lumid
// closes it in the kernel, even when no cleanup code has a chance to run.
func startChild(cmd *exec.Cmd, interactive bool) (*child, terminal.Device, error) {
	if cmd.Err != nil {
		return nil, nil, cmd.Err
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, nil, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		windows.CloseHandle(job)
		return nil, nil, err
	}
	if !interactive {
		cmd.Env = append(cmd.Env, "CODEX_DAEMON_SHUTDOWN_SOCKET=1")
	}
	dev, proc, err := terminal.LaunchInJob(cmd, job, interactive)
	if err != nil {
		windows.CloseHandle(job)
		return nil, nil, err
	}
	c := &child{pid: proc.Pid, done: make(chan struct{}), kill: proc.Kill}
	go func() {
		proc.Wait()
		windows.CloseHandle(job)
		close(c.done)
	}()
	return c, dev, nil
}

// Codex 0.180's managed shutdown handshake for a server without a console.
func (p *process) shutdown() {
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	conn, err := dial(ctx, p.socket, "/daemon/shutdown")
	if err != nil {
		return
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	conn.SetReadDeadline(deadline)
	conn.SetWriteDeadline(deadline)
	pid := strconv.Itoa(p.server.pid)
	if conn.WriteMessage(websocket.TextMessage, []byte(pid)) == nil {
		if _, ack, err := conn.ReadMessage(); err == nil && string(ack) == pid {
			conn.WriteMessage(websocket.CloseMessage, nil)
		}
	}
}

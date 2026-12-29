//go:build !windows

package codex

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"github.com/WAcry/lumi/internal/adapter/terminal"
	"golang.org/x/sys/unix"
)

// Re-exec even for the TUI. Its stdin belongs to the PTY, so use fd 3
// for parent liveness and fd 4 for a one-shot exec acknowledgement.
const watchArg = "--lumi-codex-watch"

func startChild(cmd *exec.Cmd, interactive bool) (*child, terminal.Device, error) {
	if cmd.Err != nil {
		return nil, nil, cmd.Err
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, nil, err
	}
	life, owner, err := os.Pipe()
	if err != nil {
		return nil, nil, err
	}
	defer life.Close()
	status, ready, err := os.Pipe()
	if err != nil {
		owner.Close()
		return nil, nil, err
	}
	defer status.Close()
	mode := "server"
	if interactive {
		mode = "tui"
	}
	guard := exec.Command(exe, append([]string{watchArg, mode, cmd.Path}, cmd.Args[1:]...)...)
	guard.Dir, guard.Env = cmd.Dir, cmd.Env
	guard.ExtraFiles = []*os.File{life, ready}
	var dev terminal.Device
	if interactive {
		dev, _, err = terminal.Launch(guard)
	} else {
		guard.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		err = guard.Start()
	}
	ready.Close()
	if err != nil {
		owner.Close()
		return nil, nil, err
	}
	c := &child{done: make(chan struct{}), kill: owner.Close}
	go func() {
		guard.Wait()
		owner.Close()
		close(c.done)
	}()
	if _, err := fmt.Fscanln(status, &c.pid); err != nil || c.pid <= 0 {
		owner.Close()
		<-c.done
		if dev != nil {
			dev.Close()
		}
		return nil, nil, fmt.Errorf("codex: could not start %s", cmd.Path)
	}
	return c, dev, nil
}

func init() {
	if len(os.Args) < 4 || os.Args[1] != watchArg {
		return
	}
	owner, ready := os.NewFile(3, "parent"), os.NewFile(4, "status")
	unix.CloseOnExec(3)
	unix.CloseOnExec(4)
	// Do not let a PTY hangup kill the supervisor before it reaps Codex.
	signal.Notify(make(chan os.Signal, 1), unix.SIGHUP, unix.SIGINT)
	prepareWatchdog()
	cmd := exec.Command(os.Args[3], os.Args[4:]...)
	if os.Args[2] == "tui" {
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	} else {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	}
	if cmd.Start() != nil {
		os.Exit(1)
	}
	fmt.Fprintln(ready, cmd.Process.Pid)
	ready.Close()
	lost := make(chan struct{})
	go func() { var b [1]byte; owner.Read(b[:]); close(lost) }()
	done := make(chan struct{})
	go func() { cmd.Wait(); close(done) }()
	select {
	case <-lost:
		// Codex starts some tools in new process groups or PTYs. Freeze
		// each parent before walking its children so no new group escapes.
		killDescendants(os.Getpid())
		cmd.Process.Kill()
		<-done
	case <-done:
	}
	if os.Args[2] == "server" {
		unix.Kill(-cmd.Process.Pid, unix.SIGKILL)
	}
	reapOrphans()
	os.Exit(0)
}

func killDescendants(pid int) {
	for _, child := range children(pid) {
		if unix.Kill(child, unix.SIGSTOP) == nil {
			killDescendants(child)
			unix.Kill(child, unix.SIGKILL)
		}
	}
}

func (p *process) shutdown() {
	unix.Kill(p.server.pid, unix.SIGTERM)
}

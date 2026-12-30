//go:build !windows

package child

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"golang.org/x/sys/unix"
)

// fd 3 signals parent liveness and fd 4 acknowledges exec.
const watchArg = "--lumi-watch"

func start(cmd *exec.Cmd, in, out, stderr *os.File) (*Process, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	life, owner, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer life.Close()
	status, ready, err := os.Pipe()
	if err != nil {
		owner.Close()
		return nil, err
	}
	defer status.Close()
	guard := exec.Command(exe, append([]string{watchArg, cmd.Path}, cmd.Args[1:]...)...)
	guard.Dir, guard.Env = cmd.Dir, cmd.Env
	guard.Stdin, guard.Stdout, guard.Stderr = in, out, stderr
	guard.ExtraFiles = []*os.File{life, ready}
	guard.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = guard.Start()
	ready.Close()
	if err != nil {
		owner.Close()
		return nil, err
	}
	c := &Process{Done: make(chan struct{}), Kill: owner.Close}
	go func() {
		guard.Wait()
		owner.Close()
		close(c.Done)
	}()
	if _, err := fmt.Fscanln(status, &c.PID); err != nil || c.PID <= 0 {
		owner.Close()
		<-c.Done
		return nil, fmt.Errorf("could not start %s", cmd.Path)
	}
	return c, nil
}

func init() {
	if len(os.Args) < 3 || os.Args[1] != watchArg {
		return
	}
	owner, ready := os.NewFile(3, "parent"), os.NewFile(4, "status")
	unix.CloseOnExec(3)
	unix.CloseOnExec(4)
	signal.Notify(make(chan os.Signal, 1), unix.SIGHUP, unix.SIGINT)
	prepareWatchdog()
	cmd := exec.Command(os.Args[2], os.Args[3:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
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
		// Tools may start their own process groups. Freeze
		// each parent before walking its children so no new group escapes.
		killDescendants(os.Getpid())
		cmd.Process.Kill()
		<-done
	case <-done:
	}
	unix.Kill(-cmd.Process.Pid, unix.SIGKILL)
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

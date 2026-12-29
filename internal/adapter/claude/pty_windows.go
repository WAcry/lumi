package claude

import (
	"os"
	"os/exec"
	"syscall"

	"github.com/charmbracelet/x/conpty"
	"golang.org/x/sys/windows"
)

func launch(cmd *exec.Cmd) (ptyDevice, *os.Process, error) {
	p, err := conpty.New(cols, rows, 0)
	if err != nil {
		return nil, nil, err
	}
	pid, handle, err := p.Spawn(cmd.Path, cmd.Args, &syscall.ProcAttr{Dir: cmd.Dir, Env: cmd.Env})
	if err != nil {
		p.Close()
		return nil, nil, err
	}
	defer windows.CloseHandle(windows.Handle(handle))
	proc, err := os.FindProcess(pid)
	if err != nil {
		windows.TerminateProcess(windows.Handle(handle), 1)
		p.Close()
		return nil, nil, err
	}
	return p, proc, nil
}

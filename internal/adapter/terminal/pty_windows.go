package terminal

import (
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"github.com/charmbracelet/x/conpty"
	"golang.org/x/sys/windows"
)

func Launch(cmd *exec.Cmd) (Device, *os.Process, error) {
	p, err := newConsole()
	if err != nil {
		return nil, nil, err
	}
	pid, handle, err := p.Spawn(cmd.Path, cmd.Args, &syscall.ProcAttr{Dir: cmd.Dir, Env: cmd.Environ()})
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

func newConsole() (*conpty.ConPty, error) { return conpty.New(Cols, Rows, 0) }

// LaunchInJob attaches the job at process creation. Assigning a running
// process leaves a window in which a host crash can orphan it or its children.
// conpty.Spawn only accepts a single attribute, the pseudoconsole itself.
func LaunchInJob(cmd *exec.Cmd, job windows.Handle, interactive bool) (Device, *os.Process, error) {
	attrs, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, nil, err
	}
	defer attrs.Delete()
	const jobList = 0x0002000d // PROC_THREAD_ATTRIBUTE_JOB_LIST
	if err := attrs.Update(jobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return nil, nil, err
	}

	flags := uint32(windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT)
	var dev Device
	if interactive {
		p, err := newConsole()
		if err != nil {
			return nil, nil, err
		}
		// HPCON is passed by value, unlike the pointer to the job list.
		update := windows.NewLazySystemDLL("kernel32.dll").NewProc("UpdateProcThreadAttribute")
		ok, _, err := update.Call(uintptr(unsafe.Pointer(attrs.List())), 0, windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, p.Fd(), unsafe.Sizeof(p.Fd()), 0, 0)
		if ok == 0 {
			p.Close()
			return nil, nil, err
		}
		dev = p
	} else {
		flags |= windows.CREATE_NO_WINDOW
	}
	proc, err := createProcess(cmd, attrs, flags)
	if err != nil && dev != nil {
		dev.Close()
	}
	return dev, proc, err
}

func createProcess(cmd *exec.Cmd, attrs *windows.ProcThreadAttributeListContainer, flags uint32) (*os.Process, error) {
	path, err := windows.UTF16PtrFromString(cmd.Path)
	if err != nil {
		return nil, err
	}
	line, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(cmd.Args))
	if err != nil {
		return nil, err
	}
	var dir *uint16
	if cmd.Dir != "" {
		dir, err = windows.UTF16PtrFromString(cmd.Dir)
		if err != nil {
			return nil, err
		}
	}
	env := utf16.Encode([]rune(strings.Join(cmd.Environ(), "\x00") + "\x00\x00"))
	si := windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Flags = windows.STARTF_USESTDHANDLES
	var pi windows.ProcessInformation
	if err := windows.CreateProcess(path, line, nil, nil, false, flags, &env[0], dir, &si.StartupInfo, &pi); err != nil {
		return nil, err
	}
	defer windows.CloseHandle(pi.Thread)
	defer windows.CloseHandle(pi.Process)
	return os.FindProcess(int(pi.ProcessId))
}

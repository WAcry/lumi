//go:build e2e

package codex

import "golang.org/x/sys/windows"

func running(pid int) bool {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return err != windows.ERROR_INVALID_PARAMETER
	}
	defer windows.CloseHandle(h)
	state, _ := windows.WaitForSingleObject(h, 0)
	return state != windows.WAIT_OBJECT_0
}

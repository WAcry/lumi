//go:build e2e && !windows

package codex

import "golang.org/x/sys/unix"

func running(pid int) bool { return unix.Kill(pid, 0) != unix.ESRCH }

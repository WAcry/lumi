package codex

import "golang.org/x/sys/unix"

func prepareWatchdog() {}
func reapOrphans()     {}
func children(pid int) []int {
	procs, _ := unix.SysctlKinfoProcSlice("kern.proc.all")
	var pids []int
	for _, proc := range procs {
		if int(proc.Eproc.Ppid) == pid && proc.Proc.P_pid > 0 {
			pids = append(pids, int(proc.Proc.P_pid))
		}
	}
	return pids
}

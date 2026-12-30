package child

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func prepareWatchdog() { unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }

// Children are listed per task, including those started by Rust worker threads.
func children(pid int) []int {
	root := "/proc/" + strconv.Itoa(pid) + "/task/"
	tasks, _ := os.ReadDir(root)
	var pids []int
	for _, task := range tasks {
		data, _ := os.ReadFile(root + task.Name() + "/children")
		for _, s := range strings.Fields(string(data)) {
			if id, err := strconv.Atoi(s); err == nil && id > 0 {
				pids = append(pids, id)
			}
		}
	}
	return pids
}

func reapOrphans() {
	for {
		killDescendants(os.Getpid())
		if _, err := unix.Wait4(-1, nil, 0, nil); err == unix.ECHILD {
			return
		}
	}
}

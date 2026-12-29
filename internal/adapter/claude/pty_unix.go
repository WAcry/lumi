//go:build !windows

package claude

import (
	"os"
	"os/exec"

	"github.com/creack/pty"
)

type unixPTY struct{ *os.File }

func (p unixPTY) Resize(w, h int) error {
	return pty.Setsize(p.File, &pty.Winsize{Cols: uint16(w), Rows: uint16(h)})
}

func launch(cmd *exec.Cmd) (ptyDevice, *os.Process, error) {
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, nil, err
	}
	return unixPTY{f}, cmd.Process, nil
}

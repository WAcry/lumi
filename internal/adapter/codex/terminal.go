package codex

import (
	"io"
	"os"
	"os/exec"
	"sync"

	"github.com/WAcry/lumi/internal/adapter/terminal"
)

// A viewer owns a reference to exactly one incarnation of the TUI. A
// canceled subscription from a previous incarnation cannot kill a new one.
type tui struct {
	mu      sync.Mutex
	command func() *exec.Cmd
	run     *viewer
}

type viewer struct {
	*terminal.Terminal
	proc *child
	refs int
}

func (t *tui) bind(i *instance, socket, id, cwd string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	t.command = func() *exec.Cmd {
		cmd := i.command("resume", id, "--remote", "unix://"+socket, "--cd", cwd)
		cmd.Args = append(cmd.Args, "-c", "tui.alternate_screen=always")
		cmd.Dir = cwd
		return cmd
	}
}

func (t *tui) Attach() ([]byte, <-chan []byte, func(), error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.command == nil {
		return nil, nil, nil, errClosed
	}
	if t.run == nil {
		proc, dev, err := startChild(t.command(), true)
		if err != nil {
			return nil, nil, nil, err
		}
		v := &viewer{Terminal: terminal.New(dev), proc: proc}
		t.run = v
		go v.ReadLoop()
		go func() {
			<-proc.done
			t.mu.Lock()
			if t.run == v {
				t.run = nil
			}
			t.mu.Unlock()
			v.Close()
		}()
	}
	v := t.run
	repaint, out, cancel, err := v.Attach()
	if err != nil {
		return nil, nil, nil, err
	}
	v.refs++
	return repaint, out, sync.OnceFunc(func() {
		cancel()
		t.mu.Lock()
		v.refs--
		if t.run == v && v.refs == 0 {
			t.stop()
		}
		t.mu.Unlock()
	}), nil
}

// Never send interrupt keys merely because a viewer left: the turn belongs
// to the server and may still be running in the conversation pane.
func (t *tui) stop() {
	if v := t.run; v != nil {
		t.run = nil
		v.proc.kill()
		<-v.proc.done
	}
}

func (t *tui) close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.command = nil
	t.stop()
}

func (t *tui) current() *viewer {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.run
}

func (t *tui) Write(data []byte) (int, error) {
	if v := t.current(); v != nil {
		return v.Write(data)
	}
	return 0, io.ErrClosedPipe
}

func (t *tui) Text() string {
	if v := t.current(); v != nil {
		return v.Text()
	}
	return ""
}

func (t *tui) Resize(w, h int) error {
	if v := t.current(); v != nil {
		return v.Resize(w, h)
	}
	return io.ErrClosedPipe
}

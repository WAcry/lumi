// Package child runs stdio harnesses and owns their entire process trees.
package child

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type Process struct {
	PID           int
	Stdin, Stdout *os.File
	Done          chan struct{}
	Kill          func() error
	mu            sync.Mutex
	tail          string
}

func Start(cmd *exec.Cmd) (*Process, error) {
	if cmd.Err != nil {
		return nil, cmd.Err
	}
	in, stdin, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer in.Close()
	stdout, out, err := os.Pipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	defer out.Close()
	r, stderr, err := os.Pipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		return nil, err
	}
	defer stderr.Close()
	p, err := start(cmd, in, out, stderr)
	if err != nil {
		stdin.Close()
		stdout.Close()
		r.Close()
		return nil, err
	}
	p.Stdin, p.Stdout = stdin, stdout
	go func() { defer r.Close(); io.Copy(p, r) }()
	return p, nil
}

// Keep a bounded diagnostic for startup failures without mixing stderr into JSON.
func (p *Process) Write(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tail += string(b)
	if len(p.tail) > 4096 {
		p.tail = p.tail[len(p.tail)-4096:]
	}
	return len(b), nil
}
func (p *Process) Stderr() string { p.mu.Lock(); defer p.mu.Unlock(); return strings.TrimSpace(p.tail) }

// A stalled reader must not strand the session loop on a full pipe.
func (p *Process) WriteJSON(v any) error {
	timer := time.AfterFunc(30*time.Second, func() { p.Kill() })
	defer timer.Stop()
	return json.NewEncoder(p.Stdin).Encode(v)
}

func (p *Process) Close() {
	p.Stdin.Close()
	select {
	case <-p.Done:
	case <-time.After(2 * time.Second):
		p.Kill()
		<-p.Done
	}
	p.Stdout.Close()
}

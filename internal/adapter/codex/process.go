package codex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

type object = map[string]any

type packet struct {
	ID     json.RawMessage
	Method string
	Params json.RawMessage
	Result json.RawMessage
	Error  *struct {
		Code    int
		Message string
	}
}

type process struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	wire  chan packet
	stop  chan struct{}
	err   error // read after wire closes

	nextID int
	queue  []packet
}

func launch(ctx context.Context, cfg core.Instance, env []string) (*process, error) {
	binary := cfg.Binary
	if binary == "" {
		binary = "codex"
	}
	args := []string{"app-server"}
	for _, override := range cfg.Args {
		// Let Codex parse dotted keys, TOML values and unquoted strings.
		args = append(args, "-c", override)
	}
	cmd := exec.Command(binary, args...)
	cmd.Env = append([]string{}, env...)
	if cfg.ConfigDir != "" {
		cmd.Env = append(cmd.Env, "CODEX_HOME="+cfg.ConfigDir)
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &process{cmd: cmd, stdin: in, wire: make(chan packet), stop: make(chan struct{})}
	go p.read(out)
	// 0.180 gates named permission profiles, thread/settings/update and
	// the reviewer in config/read on experimentalApi.
	err = p.call(ctx, "initialize", object{"clientInfo": object{"name": "lumi", "version": "0"},
		"capabilities": object{"experimentalApi": true}}, nil)
	if err == nil {
		err = p.send(object{"method": "initialized"})
	}
	if err != nil {
		p.close()
		return nil, err
	}
	return p, nil
}

func (p *process) read(stdout io.Reader) {
	defer close(p.wire)
	dec := json.NewDecoder(stdout) // thread/read can be much larger than a scanner line
	for {
		var msg packet
		if err := dec.Decode(&msg); err != nil {
			p.err = fmt.Errorf("codex app-server: %w", err)
			return
		}
		select {
		case p.wire <- msg:
		case <-p.stop:
			return
		}
	}
}

func (p *process) close() {
	close(p.stop)
	p.stdin.Close()
	timer := time.AfterFunc(2*time.Second, func() { p.cmd.Process.Kill() })
	for range p.wire {
	}
	p.cmd.Wait()
	timer.Stop()
}

func (p *process) send(v object) error {
	return json.NewEncoder(p.stdin).Encode(v)
}

// The instance loop is the only writer and makes one RPC at a time. Buffer
// interleaved notifications until the response binds the thread or turn ID.
// In particular turn/started may arrive before turn/start returns.
func (p *process) call(ctx context.Context, method string, params object, result any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.nextID++
	if err := p.send(object{"id": p.nextID, "method": method, "params": params}); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("codex %s: %w", method, ctx.Err())
		case msg, ok := <-p.wire:
			if !ok {
				return p.err
			}
			if msg.Method != "" {
				p.queue = append(p.queue, msg)
				continue
			}
			if string(msg.ID) != strconv.Itoa(p.nextID) {
				continue // late response to a canceled call
			}
			if msg.Error != nil {
				return fmt.Errorf("codex %s (%d): %s", method, msg.Error.Code, msg.Error.Message)
			}
			if msg.Result == nil {
				return errors.New("codex " + method + ": missing result")
			}
			if result != nil {
				return json.Unmarshal(msg.Result, result)
			}
			return nil
		}
	}
}

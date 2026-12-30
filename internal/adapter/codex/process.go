package codex

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"time"

	"github.com/WAcry/lumi/internal/adapter/child"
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
	server    *child.Process
	writeJSON func(any) error
	wire      chan packet
	stop      chan struct{}
	err       error // read after wire closes

	nextID int
	queue  []packet
}

func (i *instance) command(args ...string) *exec.Cmd {
	for _, override := range i.cfg.Args {
		args = append(args, "-c", override)
	}
	cmd := exec.Command(cmp.Or(i.cfg.Binary, "codex"), args...)
	cmd.Env = append([]string{}, i.env...)
	if i.cfg.ConfigDir != "" {
		cmd.Env = append(cmd.Env, "CODEX_HOME="+i.cfg.ConfigDir)
	}
	return cmd
}

func (i *instance) launch(ctx context.Context) (*process, error) {
	server, err := child.Start(i.command("app-server"))
	if err != nil {
		return nil, err
	}
	p := &process{server: server, wire: make(chan packet), stop: make(chan struct{}), writeJSON: server.WriteJSON}
	go p.read()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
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

func (p *process) read() {
	defer close(p.wire)
	decoder := json.NewDecoder(p.server.Stdout)
	for {
		var msg packet
		if err := decoder.Decode(&msg); err != nil {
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
	p.server.Close()
	for range p.wire {
	}
}

func (p *process) send(v object) error { return p.writeJSON(v) }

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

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

const rpcTimeout = 45 * time.Second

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

type rpcError struct {
	method  string
	code    int
	message string
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("codex %s (%d): %s", e.method, e.code, e.message)
}

type rpc struct {
	params object
	result any
	err    error
}

func (p *process) call(ctx context.Context, method string, params object, result any) error {
	calls := []rpc{{params: params, result: result}}
	p.batch(ctx, method, calls)
	return calls[0].err
}

// The instance loop owns the wire. Write the whole batch before waiting
// for any response and buffer interleaved notifications for dispatch.
func (p *process) batch(ctx context.Context, method string, calls []rpc) {
	ctx, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	pending := make(map[string]*rpc, len(calls))
	for k := range calls {
		c := &calls[k]
		if c.err = ctx.Err(); c.err != nil {
			continue
		}
		p.nextID++
		c.err = p.send(object{"id": p.nextID, "method": method, "params": c.params})
		if c.err == nil {
			pending[strconv.Itoa(p.nextID)] = c
		}
	}
	for len(pending) > 0 {
		var err error
		select {
		case <-ctx.Done():
			err = fmt.Errorf("codex %s: %w", method, ctx.Err())
		case msg, ok := <-p.wire:
			if !ok {
				err = p.err
				break
			}
			if msg.Method != "" {
				p.queue = append(p.queue, msg)
				continue
			}
			c := pending[string(msg.ID)]
			if c == nil {
				continue // late response to a canceled call
			}
			delete(pending, string(msg.ID))
			if msg.Error != nil {
				c.err = &rpcError{method, msg.Error.Code, msg.Error.Message}
			} else if msg.Result == nil {
				c.err = errors.New("codex " + method + ": missing result")
			} else if c.result != nil {
				c.err = json.Unmarshal(msg.Result, c.result)
			}
			continue
		}
		for _, c := range pending {
			c.err = err
		}
		return
	}
}

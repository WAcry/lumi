package codex

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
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
	server    *child
	socket    string
	conn      *websocket.Conn
	writeJSON func(any) error
	wire      chan packet
	stop      chan struct{}
	err       error // read after wire closes

	nextID int
	queue  []packet
}

func socketPath(home string) (string, error) {
	if home == "" {
		return "", errors.New("codex: missing lumid home")
	}
	dir, err := filepath.Abs(filepath.Join(home, "run"))
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, rand.Text()[:10]+".sock")
	maxBytes := 107 // sun_path includes the trailing NUL.
	if runtime.GOOS == "darwin" {
		maxBytes = 103
	}
	if len(path) > maxBytes {
		return "", fmt.Errorf("codex: socket path too long (%d bytes, maximum %d). Choose a shorter LUMI_HOME: %s", len(path), maxBytes, path)
	}
	// On Windows only Codex can create run with its required protected DACL.
	if runtime.GOOS == "windows" {
		return path, nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return "", err
	}
	return path, nil
}

func (i *instance) command(args ...string) *exec.Cmd {
	for _, override := range i.cfg.Args {
		args = append(args, "-c", override)
	}
	cmd := exec.Command(cmp.Or(i.cfg.Binary, "codex"), args...)
	cmd.Env = append([]string{}, i.env...)
	cmd.Env = append(cmd.Env, "TERM=xterm-256color")
	if i.cfg.ConfigDir != "" {
		cmd.Env = append(cmd.Env, "CODEX_HOME="+i.cfg.ConfigDir)
	}
	return cmd
}

// The URL only supplies the WebSocket handshake. Never dial TCP or use
// Codex's default control socket, including on a startup failure.
func dial(ctx context.Context, path, route string) (*websocket.Conn, error) {
	d := websocket.Dialer{HandshakeTimeout: 2 * time.Second, NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	conn, resp, err := d.DialContext(ctx, "ws://localhost"+route, nil)
	if resp != nil {
		resp.Body.Close()
	}
	return conn, err
}

func (i *instance) launch(ctx context.Context) (*process, error) {
	path, err := socketPath(i.home)
	if err != nil {
		return nil, err
	}
	cmd := i.command("app-server", "--listen", "unix://"+path)
	server, _, err := startChild(cmd, false)
	if err != nil {
		return nil, err
	}
	p := &process{server: server, socket: path, wire: make(chan packet), stop: make(chan struct{})}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for {
		p.conn, err = dial(ctx, path, "/")
		if err == nil {
			break
		}
		select {
		case <-server.done:
			return nil, fmt.Errorf("codex app-server exited before listening on %s: %w", path, err)
		case <-ctx.Done():
			server.kill()
			<-server.done
			return nil, fmt.Errorf("codex app-server startup: %w (%v)", ctx.Err(), err)
		case <-time.After(25 * time.Millisecond):
		}
	}
	p.writeJSON = func(v any) error {
		p.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := p.conn.WriteJSON(v); err != nil {
			p.conn.Close()
			return err
		}
		return nil
	}
	go p.read()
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
	for {
		var msg packet
		// ReadJSON reassembles continuation frames, including large thread/read replies.
		if err := p.conn.ReadJSON(&msg); err != nil {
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
	p.conn.Close()
	for range p.wire {
	}
	select {
	case <-p.server.done:
	default:
		p.shutdown()
		select {
		case <-p.server.done:
		case <-time.After(2 * time.Second):
			p.server.kill()
			<-p.server.done
		}
	}
	os.Remove(p.socket)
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

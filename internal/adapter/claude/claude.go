// Package claude drives an interactive Claude Code terminal.
package claude

import (
	"cmp"
	"context"
	"crypto/rand"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

//go:embed mod/.claude-plugin/plugin.json mod/hooks/*
var plugin embed.FS

type adapter struct {
	mod func() (string, error)
}

func New(home string) core.Adapter {
	return &adapter{mod: sync.OnceValues(func() (string, error) {
		dir := filepath.Join(home, "mod", "0.1.0")
		for _, path := range []string{".claude-plugin/plugin.json", "hooks/hooks.json", "hooks/register.js"} {
			data, err := plugin.ReadFile("mod/" + path)
			if err != nil {
				return "", err
			}
			dest := filepath.Join(dir, path)
			if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
				return "", err
			}
			if err := os.WriteFile(dest, data, 0600); err != nil {
				return "", err
			}
		}
		return dir, nil
	})}
}

func (*adapter) Harness() core.Harness { return core.HarnessClaude }

func sessionID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func command(spec core.SessionSpec, id, mod, url string) (*exec.Cmd, error) {
	if err := os.MkdirAll(spec.StateDir, 0700); err != nil {
		return nil, err
	}
	settings := filepath.Join(spec.StateDir, "claude-settings.json")
	mcp := filepath.Join(spec.StateDir, "claude-mcp.json")
	if err := os.WriteFile(settings, hookSettings(url+"hook"), 0600); err != nil {
		return nil, err
	}
	data, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{"lumi": map[string]string{"type": "http", "url": spec.MCPURL}}})
	if err := os.WriteFile(mcp, data, 0600); err != nil {
		return nil, err
	}
	flag := "--session-id"
	if spec.NativeID != "" {
		flag = "--resume"
	}
	// Lumi's own tools never ask: under the default permission mode every
	// thread_send would otherwise wait for the user.
	args := []string{flag, id, "--plugin-dir", mod, "--settings", settings, "--mcp-config", mcp, "--allowedTools", "mcp__lumi"}
	if !spec.Instance.KeepNativeSubagents {
		args = append(args, "--disallowedTools", "Agent", "Workflow")
	}
	if spec.Settings.Model != "" {
		args = append(args, "--model", spec.Settings.Model)
	}
	if spec.Settings.Effort != "" {
		args = append(args, "--effort", spec.Settings.Effort)
	}
	// 2.1.358 only injects mcp_instructions_delta on native input or after
	// a tool call. Even asUser submits otherwise miss it on the first step.
	if spec.Instructions != "" {
		args = append(args, "--append-system-prompt", spec.Instructions)
	}
	cmd := exec.Command(cmp.Or(spec.Instance.Binary, "claude"), append(args, spec.Instance.Args...)...)
	cmd.Dir = spec.Cwd
	cmd.Env = append(spec.Env[:len(spec.Env):len(spec.Env)], "LUMI_BRIDGE="+url)
	if spec.Instance.ConfigDir != "" {
		cmd.Env = append(cmd.Env, "CLAUDE_CONFIG_DIR="+spec.Instance.ConfigDir)
	}
	return cmd, cmd.Err
}

type session struct {
	id       string
	cwd      string
	term     *terminal
	proc     *os.Process
	events   chan core.Event
	done     chan struct{}
	commands chan *call

	mu                     sync.Mutex // serializes mod, hook, terminal and process events
	ready, closing, exited bool
	turn                   string
	nextOrigin             core.Origin
	state                  core.State
	offset                 int
	failure                string
	interrupted            bool
	calls                  map[string]*call
	requests               map[string]*request
}

func (a *adapter) Open(ctx context.Context, spec core.SessionSpec) (core.Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	mod, err := a.mod()
	if err != nil {
		return nil, err
	}
	s := &session{
		id: spec.NativeID, cwd: spec.Cwd,
		events: make(chan core.Event, 64), done: make(chan struct{}),
		commands: make(chan *call), calls: make(map[string]*call),
		requests: make(map[string]*request),
	}
	if s.id == "" {
		s.id = sessionID()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /event", s.event)
	mux.HandleFunc("GET /poll", s.poll)
	mux.HandleFunc("POST /hook", s.hook)
	url, unmount := spec.Loopback.Mount(mux)
	cmd, err := command(spec, s.id, mod, url)
	if err != nil {
		unmount()
		return nil, err
	}
	p, proc, err := launch(cmd)
	if err != nil {
		unmount()
		return nil, err
	}
	s.proc = proc
	s.term = newTerminal(p)
	go s.term.read()
	go s.watchStartup()
	go s.wait(unmount)
	return s, nil
}

func (s *session) NativeID() string          { return s.id }
func (s *session) Events() <-chan core.Event { return s.events }
func (s *session) Terminal() core.Terminal   { return s.term }

// Caller holds mu.
func (s *session) emit(e core.Event) {
	if s.exited {
		return
	}
	e.At = time.Now()
	s.events <- e
}

func (s *session) wait(unmount func()) {
	state, err := s.proc.Wait()
	s.mu.Lock()
	close(s.done)
	for id := range s.requests {
		s.resolve(id)
	}
	exit := core.Event{Kind: core.EvExited}
	if !s.closing {
		exit.Error = "Claude Code exited unexpectedly"
		if err != nil {
			exit.Error += ": " + err.Error()
		} else {
			exit.Error += ": " + state.String()
		}
	}
	s.emit(exit)
	s.exited = true
	close(s.events)
	s.mu.Unlock()
	unmount()
	s.term.close()
}

func (s *session) Interrupt(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err := s.term.Write([]byte{27})
	return err
}

func (s *session) Close(ctx context.Context) error {
	s.mu.Lock()
	if !s.closing && !s.exited {
		s.closing = true
		go s.shutdown()
	}
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		s.proc.Kill()
		return ctx.Err()
	}
}

func (s *session) shutdown() {
	// Ctrl+C twice exits even when there is a draft or an open dialog.
	go func() {
		s.term.Write([]byte{3})
		select {
		case <-s.done:
			return
		case <-time.After(250 * time.Millisecond):
		}
		s.term.Write([]byte{3})
	}()
	select {
	case <-s.done:
	case <-time.After(5 * time.Second):
		s.proc.Kill()
	}
}

var errClosed = errors.New("Claude Code session closed")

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
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WAcry/lumi/internal/adapter/terminal"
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
	if p := spec.Settings.Permission; p != "" {
		mode, ok := modes[p]
		if !ok {
			return nil, fmt.Errorf("unknown Claude Code permission %q", p)
		}
		args = append(args, "--permission-mode", mode)
	}
	// 2.1.358 only injects mcp_instructions_delta on native input or after
	// a tool call. Even asUser submits otherwise miss it on the first step.
	if spec.Instructions != "" {
		args = append(args, "--append-system-prompt", spec.Instructions)
	}
	// A thread choice takes precedence over the corresponding instance
	// default, without passing duplicate flags to the CLI.
	for i := 0; i < len(spec.Instance.Args); i++ {
		arg := spec.Instance.Args[i]
		flag, _, inline := strings.Cut(arg, "=")
		if (flag == "--model" && spec.Settings.Model != "") || (flag == "--effort" && spec.Settings.Effort != "") ||
			(flag == "--permission-mode" && spec.Settings.Permission != "") {
			if !inline {
				i++
			}
			continue
		}
		if flag == "--dangerously-skip-permissions" && spec.Settings.Permission != "" {
			continue
		}
		args = append(args, arg)
	}
	cmd := exec.Command(cmp.Or(spec.Instance.Binary, "claude"), args...)
	cmd.Dir = spec.Cwd
	cmd.Env = append(spec.Env[:len(spec.Env):len(spec.Env)], "LUMI_BRIDGE="+url, "CLAUDE_CODE_DISABLE_AGENT_VIEW=1")
	if spec.Instance.ConfigDir != "" {
		cmd.Env = append(cmd.Env, "CLAUDE_CONFIG_DIR="+spec.Instance.ConfigDir)
	}
	return cmd, cmd.Err
}

type session struct {
	spec              core.SessionSpec
	mod, url          string
	submitMu          sync.Mutex
	effective, chosen core.Settings
	defaults          core.Settings
	hasHistory        bool
	restarted         chan struct{}
	restartCmd        *exec.Cmd
	fullDeclined      bool
	processDone       chan struct{}
	idMu              sync.RWMutex // NativeID must stay readable while the event queue is full.
	id                string
	cwd               string
	term              *terminal.Terminal
	proc              *os.Process
	events            chan core.Event
	done              chan struct{}
	commands          chan *call

	mu                     sync.Mutex // serializes mod, hook, terminal and process events
	ready, closing, exited bool
	turn                   string
	nextOrigin             core.Origin
	awaitingCommand        bool
	state                  core.State
	offset                 int
	failure                string
	interrupted            bool
	background             atomic.Bool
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
		spec: spec, mod: mod, chosen: spec.Settings, effective: spec.Settings, hasHistory: spec.NativeID != "", processDone: make(chan struct{}),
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
	s.url = url
	cmd, err := command(spec, s.id, mod, url)
	if err != nil {
		unmount()
		return nil, err
	}
	p, proc, err := terminal.Launch(cmd)
	if err != nil {
		unmount()
		return nil, err
	}
	s.proc = proc
	s.term = terminal.New(p)
	go s.term.ReadLoop()
	go s.watchStartup(s.processDone)
	go s.wait(unmount)
	return s, nil
}

func (s *session) NativeID() string {
	s.idMu.RLock()
	defer s.idMu.RUnlock()
	return s.id
}
func (s *session) Events() <-chan core.Event { return s.events }
func (s *session) Busy() bool                { return s.background.Load() }
func (s *session) Terminal() core.Terminal   { return s.term }

// Caller holds mu.
func (s *session) emit(e core.Event) {
	if s.exited {
		return
	}
	e.At = time.Now()
	if e.Kind == core.EvReady || e.Kind == core.EvTurnStarted {
		settings := s.effective
		e.Settings = &settings
	}
	s.events <- e
}

func (s *session) wait(unmount func()) {
	state, err := s.proc.Wait()
	s.mu.Lock()
	close(s.processDone)
	// "No, exit" ends Claude with status 1, including when answered natively.
	// Keep the original submit waiting for the previous mode to be ready.
	if !s.closing && s.restarted != nil && s.restartCmd == nil && err == nil && state.ExitCode() == 1 {
		for id, q := range s.requests {
			if q.bypass {
				s.resolve(id)
				s.fullDeclined = true
				s.restartCmd, err = s.resumeCommand(s.effective.Permission)
				break
			}
		}
	}
	if cmd := s.restartCmd; cmd != nil && !s.closing {
		s.restartCmd = nil
		var p terminal.Device
		var proc *os.Process
		p, proc, err = terminal.Launch(cmd)
		if err == nil {
			s.proc = proc
			s.background.Store(false)
			s.processDone = make(chan struct{})
			s.state, s.ready = "", false
			s.term.Replace(p)
			s.mu.Unlock()
			go s.watchStartup(s.processDone)
			go s.wait(unmount)
			return
		}
	}
	close(s.done)
	for id := range s.requests {
		s.resolve(id)
	}
	exit := core.Event{Kind: core.EvExited}
	if !s.closing && (err != nil || !state.Success() || !s.ready || s.turn != "" || s.state != core.StateIdle) {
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
	s.term.Close()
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
		go s.shutdown(s.proc, s.processDone)
	}
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		s.mu.Lock()
		s.proc.Kill()
		s.mu.Unlock()
		return ctx.Err()
	}
}

func (s *session) shutdown(proc *os.Process, done <-chan struct{}) {
	// Ctrl+C twice exits even when there is a draft or an open dialog.
	go func() {
		s.term.Write([]byte{3})
		select {
		case <-done:
			return
		case <-time.After(250 * time.Millisecond):
		}
		s.term.Write([]byte{3})
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		proc.Kill()
	}
}

var errClosed = errors.New("Claude Code session closed")

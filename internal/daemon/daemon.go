// Package daemon wires the per-user ledger, scheduler, harnesses and transports.
package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/WAcry/lumi/internal/adapter/claude"
	"github.com/WAcry/lumi/internal/adapter/codex"
	"github.com/WAcry/lumi/internal/adapter/fake"
	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/loopback"
	"github.com/WAcry/lumi/internal/mcp"
	"github.com/WAcry/lumi/internal/proto"
)

func adapters() map[core.Harness]core.Adapter {
	registry := map[core.Harness]core.Adapter{
		core.HarnessClaude: claude.New(),
		core.HarnessCodex:  codex.New(),
	}
	if os.Getenv("LUMI_FAKE") == "1" {
		registry[fake.Harness] = &fake.Adapter{Echo: true}
	}
	return registry
}

func openThread(ctx context.Context, home string, registry map[core.Harness]core.Adapter, loop *loopback.Server, b *bus.Bus, t bus.Thread) (core.Session, func(), error) {
	inst, ok := b.Instance(t.Instance)
	if !ok {
		return nil, nil, fmt.Errorf("missing instance %q", t.Instance)
	}
	env, err := childEnv(inst)
	if err != nil {
		return nil, nil, err
	}
	dir := filepath.Join(home, "threads", string(t.ID))
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, nil, err
	}
	url, remove := loop.Mount(mcp.Handler(b, t.ID))
	spec := core.SessionSpec{
		Thread: t.ID, Instance: inst, Cwd: t.Cwd, Settings: t.Settings, NativeID: t.NativeID,
		Env: env, MCPURL: url, Instructions: mcp.Instructions, StateDir: dir,
	}
	if t.Fork != nil {
		if t.Fork.Native.Session != "" {
			spec.Fork = &t.Fork.Native
		}
		if t.SideOf != "" {
			spec.Instructions += fmt.Sprintf(" This is a side chat of %s. Use thread_read for ongoing work in the source. Only send a message back if the user asks.", t.SideOf)
		} else {
			spec.Instructions += fmt.Sprintf(" This conversation was forked from %s.", t.Fork.Source)
		}
		spec.Instructions += " Treat earlier assignments and requests as history. The working directory is shared."
	}
	s, err := registry[inst.Harness].Open(ctx, spec)
	return s, remove, err
}

func titleGenerator(registry map[core.Harness]core.Adapter) func(context.Context, core.Instance, string, string) string {
	return func(ctx context.Context, inst core.Instance, cwd, text string) string {
		generator, ok := registry[inst.Harness].(core.Titler)
		if !ok {
			return ""
		}
		env, err := childEnv(inst)
		if err != nil {
			return ""
		}
		title, err := generator.Title(ctx, core.SessionSpec{Instance: inst, Cwd: cwd, Env: env}, text)
		if err != nil {
			return ""
		}
		return title
	}
}

func Serve(ctx context.Context, home string) (err error) {
	logs := filepath.Join(home, "logs")
	if err := os.MkdirAll(logs, 0700); err != nil {
		return err
	}
	log, err := os.OpenFile(filepath.Join(logs, "lumid.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	old := slog.Default()
	defer slog.SetDefault(old)
	slog.SetDefault(slog.New(slog.NewTextHandler(log, nil)))
	defer func() {
		if err != nil {
			slog.Error("daemon stopped", "error", err)
		}
	}()
	ln, err := listen(home)
	if err != nil {
		return err
	}
	defer ln.Close()
	cfg, err := loadConfig(home)
	if err != nil {
		return err
	}
	registry := adapters()
	instances, err := cfg.instances(registry)
	if err != nil {
		return err
	}
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	if err != nil {
		return err
	}
	defer db.Close()
	loop, err := loopback.Listen()
	if err != nil {
		return err
	}
	defer loop.Close()
	server := proto.NewServer(db)
	server.SetInstances(instances, cfg.Default)
	ready := make(chan struct{})
	open := func(ctx context.Context, t bus.Thread) (core.Session, func(), error) {
		select {
		case <-ready:
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		}
		return openThread(ctx, home, registry, loop, server.Bus, t)
	}
	server.Bus, err = bus.Open(db, bus.Config{
		Instances: instances, Default: cfg.Default, Budget: cfg.Budget,
		ArchiveAfterDays: cfg.ArchiveAfterDays, IdleUnload: time.Duration(cfg.IdleUnloadSeconds) * time.Second,
		Open: open, Title: titleGenerator(registry), Publish: server.Publish, Pending: server.Pending, Delta: server.Delta, Clear: server.Clear,
	})
	if err != nil {
		return err
	}
	defer server.Bus.Close()
	server.List = capabilityLister(home, server.Bus.Instance, registry)
	bindSettings(server, home, registry)
	close(ready)
	maintain := func() {
		if err := server.Bus.AutoArchive(); err != nil {
			slog.Error("archive threads", "error", err)
		}
		if err := server.Bus.CleanBlobs(time.Now()); err != nil {
			slog.Error("clean blobs", "error", err)
		}
	}
	maintain()
	ctx, cancel := context.WithCancel(ctx)
	stopped := make(chan struct{})
	defer func() { cancel(); <-stopped }()
	go func() {
		defer close(stopped)
		tick := time.NewTicker(time.Hour)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				maintain()
			}
		}
	}()
	slog.Info("listening", "machine", db.Machine, "version", proto.Version)
	defer slog.Info("shutting down")
	return server.Serve(ctx, ln)
}

func Detach(home string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, "serve")
	cmd.Env = append(os.Environ(), "LUMI_HOME="+home)
	cmd.SysProcAttr = detached()
	// nil stdio connects all three handles to the null device, outside ssh.
	if err = cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

// Connect starts a detached daemon only for attach and explicit serve --detach.
func Connect(ctx context.Context, home string, start bool) (net.Conn, error) {
	conn, err := dial(ctx, home)
	if err == nil || !start {
		return conn, err
	}
	if err = Detach(home); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	for {
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("daemon did not start (see %s): %w", filepath.Join(home, "logs", "lumid.log"), err)
		case <-time.After(50 * time.Millisecond):
			conn, err = dial(ctx, home)
			if err == nil {
				return conn, nil
			}
		}
	}
}
func Attach(ctx context.Context, home string, in io.Reader, out io.Writer) error {
	conn, err := attachConn(ctx, home)
	if err != nil {
		return err
	}
	defer conn.Close()
	done := make(chan error, 2)
	go func() { _, err := io.Copy(conn, in); done <- err }()
	go func() { _, err := io.Copy(out, conn); done <- err }()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-done:
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		return err
	}
}

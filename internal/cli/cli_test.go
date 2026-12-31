package cli

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/daemon"
	"github.com/WAcry/lumi/internal/proto"
)

func TestThreadCommands(t *testing.T) {
	home := t.TempDir()
	t.Setenv("LUMI_HOME", home)
	t.Setenv("LUMI_FAKE", "1")
	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	done := make(chan error, 1)
	go func() { done <- daemon.Serve(ctx, home) }()
	defer func() {
		stop()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	connect := func() *proto.Client {
		for {
			rw, err := daemon.Connect(ctx, home, false)
			if err == nil {
				c, err := proto.Connect(rw)
				if err != nil {
					t.Fatal(err)
				}
				return c
			}
			if ctx.Err() != nil {
				t.Fatal(err)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	get := func(turn int, state string) bus.Summary {
		for {
			c := connect()
			x, err := c.Index()
			c.Close()
			if err != nil {
				t.Fatal(err)
			}
			if len(x.Threads) == 1 {
				s := x.Threads[0]
				if s.Turn == turn && s.State == state && (state == "idle" || len(s.Inbox) > 0) {
					return s
				}
			}
			if ctx.Err() != nil {
				t.Fatal(x)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	run := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := Run(ctx, args, &out); err != nil {
			t.Fatal(args, err)
		}
		return strings.TrimSpace(out.String())
	}
	connect().Close()
	id := run("new", "-H", "fake", "-e", "high", "hello")
	if s := get(1, "idle"); s.Settings.Effort != "high" || s.Effective.Model != "echo" || s.Cwd == "" || !strings.Contains(run("ls"), "fake echo ") {
		t.Fatal(s)
	}
	run("configure", id, "-m", "echo-plus", "-e", "low", "-p", "edits")
	run("rename", id, "work")
	run("pin", id, "-order", "4")
	run("archive", id)
	s := get(1, "idle")
	want := core.Settings{Model: "echo-plus", Effort: "low", Permission: core.PermissionEdits}
	if s.Settings != want || s.Effective.Model != "echo" || !s.Pinned || s.Order != 4 || s.Name != "work" || !s.Archived {
		t.Fatal(s)
	}
	run("archive", id, "-off")
	run("pin", id, "-off")
	run("send", id, "again")
	s = get(2, "idle")
	if s.Effective != want || s.Archived || s.Pinned || !strings.Contains(run("ls"), "fake echo-plus ") {
		t.Fatal(s)
	}
	c := connect()
	defer c.Close()
	var got core.Listing
	err := c.Call("caps.list", proto.CommandArgs{Thread: s.ID, Kinds: []core.CapabilityKind{core.CapTool}, Server: "demo"}, &got)
	if err != nil || got.Partial || len(got.Items) != 1 {
		t.Fatal(got, err)
	}
	run("send", id, "script:ask-same")
	request := get(3, "running").Inbox[0].Request.ID
	if inbox := run("inbox"); !strings.Contains(inbox, request) || !strings.Contains(inbox, "继续吗？") {
		t.Fatal(inbox)
	}
	run("answer", request, "Yes", "No")
	get(3, "idle")
	if log := run("log", id); !strings.Contains(log, "map[a:Yes b:No]") {
		t.Fatal(log)
	}
}

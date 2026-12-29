package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/WAcry/lumi/internal/cli"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/daemon"
	"github.com/WAcry/lumi/internal/ledger"
	"github.com/WAcry/lumi/internal/proto"
)

// The test binary stands in for ssh and the detached remote executable. Only
// helper processes inherit both the private test home and the sentinel.
func TestMain(m *testing.M) {
	home := os.Getenv("LUMI_TEST_HELPER_HOME")
	if home == "" || home != os.Getenv("LUMI_HOME") {
		os.Exit(m.Run())
	}
	if slices.Equal(os.Args[1:], []string{"serve", "--detach"}) {
		if err := cli.Run(context.Background(), os.Args[1:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "serve" {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		go func() {
			for ctx.Err() == nil {
				if _, err := os.Stat(filepath.Join(home, "finish")); err == nil {
					cancel()
					return
				}
				time.Sleep(20 * time.Millisecond)
			}
		}()
		err := daemon.Serve(ctx, home)
		os.WriteFile(filepath.Join(home, "exited"), []byte(fmt.Sprint(err)), 0600)
		if err != nil {
			os.Exit(1)
		}
		return
	}
	args := os.Args[1:]
	flags := []string{"-T", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "test-host"}
	if len(args) != len(flags)+1 || !slices.Equal(args[:len(flags)], flags) {
		os.Exit(2)
	}
	command := args[len(flags)]
	if strings.HasSuffix(command, " attach") {
		if err := cli.Run(context.Background(), []string{"attach"}, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(3)
		}
		return
	}
	if command == "uname -sm" {
		fmt.Println("Linux x86_64")
		return
	}
	sh := exec.Command(os.Getenv("LUMI_TEST_SHELL"), "-c", command)
	// The client's test home is local. As with ssh, don't forward it to sh.
	sh.Env = append(os.Environ(), "LUMI_HOME=")
	sh.Stdin = os.Stdin
	sh.Stdout = os.Stdout
	sh.Stderr = os.Stderr
	if err := sh.Run(); err != nil {
		os.Exit(4)
	}
}
func helper(t *testing.T) string {
	home := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("LUMI_HOME", home)
	t.Setenv("LUMI_TEST_HELPER_HOME", home)
	t.Setenv("LUMI_SSH", exe)
	t.Setenv("LUMI_FAKE", "1")
	return home
}
func run(t *testing.T, args ...string) string {
	t.Helper()
	var out bytes.Buffer
	if err := cli.Run(t.Context(), args, &out); err != nil {
		t.Fatal(args, err)
	}
	return strings.TrimSpace(out.String())
}
func TestAttachOverSSH(t *testing.T) {
	home := helper(t)
	// Exercise the Unix fallback. Gate 4 covers the user's login shell.
	t.Setenv("SHELL", "")
	t.Cleanup(func() {
		if err := os.WriteFile(filepath.Join(home, "finish"), nil, 0600); err != nil {
			t.Error(err)
			return
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if data, err := os.ReadFile(filepath.Join(home, "exited")); err == nil {
				if string(data) != "<nil>" {
					t.Errorf("detached daemon: %s", data)
				}
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Error("detached daemon did not exit")
	})
	got := run(t, "--host", "test-host", "status")
	if !strings.Contains(got, proto.Version) {
		t.Fatal(got)
	}
	// The first SSH process is gone. A fresh attach and a local connection see the same daemon.
	id := run(t, "new", "--host", "test-host", "-H", "fake", "over ssh")
	if !core.ThreadRef.MatchString(id) {
		t.Fatal(id)
	}
	if got = run(t, "ls"); !strings.Contains(got, id) {
		t.Fatal(got)
	}
	msg := run(t, "send", id, "second input", "--host", "test-host")
	if !core.MessageRef.MatchString(msg) {
		t.Fatal(msg)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		log := run(t, "log", id)
		if strings.Contains(log, "second input") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal(log)
		}
		time.Sleep(20 * time.Millisecond)
	}
	run(t, "budget", "reset", id)
	run(t, "stop", id)
	if got = run(t, "--host=test-host", "ls"); !strings.Contains(got, "stopped") {
		t.Fatal(got)
	}
}

func TestDaemonExitsOnCommitFailure(t *testing.T) {
	home := helper(t)
	db, err := ledger.Open(filepath.Join(home, "lumi.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("CREATE TRIGGER fail BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "serve")
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cancel()
		if cmd.ProcessState == nil {
			cmd.Wait()
		}
	}()
	for {
		conn, err := daemon.Connect(ctx, home, false)
		if err == nil {
			c, err := proto.Connect(conn)
			if err != nil {
				t.Fatal(err)
			}
			err = c.Call("thread.create", map[string]string{"harness": "fake", "task": "test"}, nil)
			c.Close()
			if err == nil {
				t.Fatal("command succeeded")
			}
			break
		}
		if ctx.Err() != nil {
			t.Fatal(err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	err = cmd.Wait()
	if ctx.Err() != nil || err == nil || cmd.ProcessState.ExitCode() != 1 {
		t.Fatal("expected exit 1", err, ctx.Err())
	}
	data, err := os.ReadFile(filepath.Join(home, "exited"))
	if err != nil || !bytes.Contains(data, []byte("disk failure")) {
		t.Fatal(string(data), err)
	}
}

func TestSSHInstall(t *testing.T) {
	home := helper(t)
	t.Setenv("HOME", home)
	t.Chdir(home)
	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = filepath.Join(os.Getenv("ProgramFiles"), "Git", "bin", "bash.exe")
	}
	if _, err := os.Stat(shell); err != nil {
		t.Skip("POSIX shell required for remote script test")
	}
	t.Setenv("LUMI_TEST_SHELL", shell)
	if err := os.Mkdir("dist", 0700); err != nil {
		t.Fatal(err)
	}
	data := []byte("#!/bin/sh\nfixture\x00binary\r\n")
	if err := os.WriteFile(filepath.Join("dist", "lumid-linux-amd64"), data, 0700); err != nil {
		t.Fatal(err)
	}
	install := func(prefix string) {
		t.Helper()
		if got := run(t, "remote", "install", "test-host"); !strings.HasPrefix(got, prefix) {
			t.Fatal(got)
		}
	}
	install("installed")
	bin := filepath.Join(home, ".lumi", "bin")
	got, err := os.ReadFile(filepath.Join(bin, proto.Version, "lumid"))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("wrong uploaded binary", err)
	}
	install("already installed")
	newer := filepath.Join(bin, "0.10.0")
	if err = os.Mkdir(newer, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(newer, "lumid"), []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	install("keeping newer")
}

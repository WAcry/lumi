// Package cli runs the command-line client over the Lumi protocol.
package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/WAcry/lumi/internal/bus"
	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/daemon"
	"github.com/WAcry/lumi/internal/proto"
	"github.com/WAcry/lumi/internal/remote"
)

const usage = `lumid serve [--detach] | attach | remote install HOST
lumid [--host HOST] status | ls | inbox
lumid [--host HOST] new [-H INSTANCE] [-C DIR] [-m MODEL] [-e EFFORT] TASK
lumid [--host HOST] fork THREAD [-seq N] [-mode branch|side|edit|rollback]
lumid [--host HOST] configure THREAD [-m MODEL] [-e EFFORT] [-p ask|edits|auto|full]
lumid [--host HOST] rename THREAD NAME | pin THREAD [-order N] [-off] | archive THREAD [-off]
lumid [--host HOST] send THREAD TEXT | log THREAD [-f]
lumid [--host HOST] allow|deny REQUEST [REASON] | answer REQUEST ANSWER...
lumid [--host HOST] interrupt|stop THREAD | budget reset THREAD`

func Run(ctx context.Context, args []string, out io.Writer) error {
	var host string
	for i := 0; i < len(args); i++ {
		if args[i] == "--host" {
			if i+1 >= len(args) || args[i+1] == "" {
				return errors.New("--host needs an SSH host")
			}
			host = args[i+1]
			args = append(args[:i], args[i+2:]...)
			break
		}
		if h, ok := strings.CutPrefix(args[i], "--host="); ok {
			if h == "" {
				return errors.New("--host needs an SSH host")
			}
			host = h
			args = append(args[:i], args[i+1:]...)
			break
		}
	}
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Fprintln(out, usage)
		return nil
	}
	op, args := args[0], args[1:]
	home, err := daemon.Home()
	if err != nil {
		return err
	}
	switch op {
	case "serve":
		fs := flag.NewFlagSet("serve", flag.ContinueOnError)
		detach := fs.Bool("detach", false, "run in the background")
		if err = fs.Parse(args); err != nil {
			return err
		}
		if fs.NArg() != 0 || host != "" {
			return errors.New(usage)
		}
		if !*detach {
			return daemon.Serve(ctx, home)
		}
		conn, err := daemon.Connect(ctx, home, true)
		if err != nil {
			return err
		}
		// Wait for configuration and recovery to finish.
		client, err := proto.Connect(conn)
		if err != nil {
			return err
		}
		return client.Close()
	case "attach":
		if len(args) != 0 || host != "" {
			return errors.New(usage)
		}
		return daemon.Attach(ctx, home, os.Stdin, out)
	case "remote":
		if len(args) != 2 || args[0] != "install" {
			return errors.New(usage)
		}
		msg, err := remote.Install(ctx, args[1])
		if err != nil {
			return err
		}
		fmt.Fprintln(out, msg)
		return nil
	}
	var rw io.ReadWriteCloser
	if host == "" {
		rw, err = daemon.Connect(ctx, home, false)
	} else {
		rw, err = remote.Dial(ctx, host)
	}
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	c, err := proto.Connect(rw)
	if err != nil {
		return err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	return execute(c, op, args, host != "", out)
}
func execute(c *proto.Client, op string, args []string, isRemote bool, out io.Writer) error {
	var arg proto.CommandArgs
	if len(args) > 0 {
		arg.Thread = core.ThreadID(args[0])
	}
	switch op {
	case "status":
		var s proto.Status
		if err := c.Call("status", nil, &s); err != nil {
			return err
		}
		fmt.Fprintf(out, "lumid %s  %s (%s/%s)  %s\nconnections %d  threads %d\n", s.Version, s.Machine.Name, s.Machine.OS, s.Machine.Arch, s.Machine.ID, s.Connections, s.Threads)
		return nil
	case "new":
		fs := flag.NewFlagSet("new", flag.ContinueOnError)
		var a bus.Spawn
		fs.StringVar(&a.Harness, "H", "", "harness or instance")
		fs.StringVar(&a.Cwd, "C", "", "working directory")
		fs.StringVar(&a.Model, "m", "", "model")
		fs.StringVar(&a.Effort, "e", "", "reasoning effort")
		if err := fs.Parse(args); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			break
		}
		if !isRemote {
			cwd, err := filepath.Abs(a.Cwd)
			if err != nil {
				return err
			}
			a.Cwd = cwd
		}
		a.Task = fs.Arg(0)
		var id core.ThreadID
		if err := c.Call("thread.create", a, &id); err != nil {
			return err
		}
		fmt.Fprintln(out, id)
		return nil
	case "fork":
		if len(args) < 1 {
			break
		}
		fs := flag.NewFlagSet(op, flag.ContinueOnError)
		fs.Int64Var(&arg.Seq, "seq", 0, "completed turn sequence, or original user input for edit")
		fs.StringVar(&arg.Mode, "mode", "branch", "branch, side, edit or rollback")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			break
		}
		var id core.ThreadID
		if err := c.Call("thread.fork", arg, &id); err != nil {
			return err
		}
		fmt.Fprintln(out, id)
		return nil
	case "configure":
		if len(args) < 2 {
			break
		}
		fs := flag.NewFlagSet(op, flag.ContinueOnError)
		model := fs.String("m", "", "model")
		effort := fs.String("e", "", "reasoning effort")
		permission := fs.String("p", "", "permission preset")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 || fs.NFlag() == 0 {
			break
		}
		arg.Settings = &bus.SettingsPatch{}
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "m":
				arg.Settings.Model = model
			case "e":
				arg.Settings.Effort = effort
			case "p":
				arg.Settings.Permission = (*core.Permission)(permission)
			}
		})
		return c.Call("thread.configure", arg, nil)
	case "rename":
		if len(args) != 2 {
			break
		}
		arg.Name = args[1]
		return c.Call("thread.rename", arg, nil)
	case "pin", "archive":
		if len(args) == 0 {
			break
		}
		fs := flag.NewFlagSet(op, flag.ContinueOnError)
		off := fs.Bool("off", false, "undo "+op)
		if op == "pin" {
			fs.IntVar(&arg.Order, "order", 0, "pin order")
		}
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			break
		}
		arg.Pinned = op == "pin" && !*off
		arg.Archived = op == "archive" && !*off
		return c.Call("thread."+op, arg, nil)
	case "send":
		if len(args) != 2 {
			break
		}
		var id core.MessageID
		if err := c.Call("thread.send", bus.Send{To: arg.Thread, Message: args[1]}, &id); err != nil {
			return err
		}
		fmt.Fprintln(out, id)
		return nil
	case "interrupt", "stop":
		if len(args) != 1 {
			break
		}
		if op == "interrupt" {
			x, err := c.Index()
			if err != nil {
				return err
			}
			for _, t := range x.Threads {
				if t.ID == arg.Thread {
					arg.Turn = t.Turn
					break
				}
			}
			if arg.Turn == 0 {
				return errors.New("turn already ended")
			}
		}
		return c.Call("thread."+op, arg, nil)
	case "budget":
		if len(args) != 2 || args[0] != "reset" {
			break
		}
		arg.Thread = core.ThreadID(args[1])
		return c.Call("budget.reset", arg, nil)
	case "allow", "deny", "answer":
		if len(args) == 0 {
			break
		}
		arg.Request = args[0]
		arg.Thread = ""
		if op == "answer" {
			if len(args) < 2 {
				break
			}
			arg.Answers = args[1:]
		} else {
			arg.Resolution.Allow = op == "allow"
			arg.Resolution.Message = strings.Join(args[1:], " ")
		}
		return c.Call("request.resolve", arg, nil)
	case "ls", "inbox":
		x, err := c.Index()
		if err != nil {
			return err
		}
		if op == "ls" {
			tree(out, x.Threads, "", "")
		} else {
			return inbox(out, c, x.Inbox)
		}
		return nil
	case "log":
		fs := flag.NewFlagSet("log", flag.ContinueOnError)
		follow := fs.Bool("f", false, "follow live events")
		if len(args) == 2 && args[1] == "-f" {
			args[0], args[1] = args[1], args[0]
		}
		if err := fs.Parse(args); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			break
		}
		return logThread(out, c, fs.Arg(0), *follow)

	}
	return errors.New(usage)
}
func tree(out io.Writer, threads []bus.Summary, parent core.ThreadID, indent string) {
	for _, t := range threads {
		if t.Parent != parent {
			continue
		}
		model := t.Effective.Model
		if model == "" {
			model = t.Model
		}
		fmt.Fprintf(out, "%s%s  %s  %s %s  %s\n", indent, t.ID, t.Name, t.Harness, model, t.Status)
		tree(out, threads, t.ID, indent+"  ")
	}
}
func inbox(out io.Writer, c *proto.Client, items []bus.Attention) error {
	for _, a := range items {
		r := a.Request
		if r != nil && a.Truncated {
			full, err := c.Request(r.ID)
			if err != nil {
				return fmt.Errorf("read pending request %s: %w", r.ID, err)
			}
			a.Title = strings.TrimSuffix(a.Title, r.Title) + full.Title
			r = &full
		}
		fmt.Fprintln(out, a.Thread, a.Title)
		if r != nil {
			fmt.Fprintln(out, " ", r.ID, r.Detail)
			for _, q := range r.Questions {
				fmt.Fprintln(out, " ", q.Text)
				for _, o := range q.Options {
					fmt.Fprintln(out, "   ", o.Label, o.Description)
				}
			}
		}
	}
	return nil
}

package claude

import (
	"bytes"
	"io"
	"strings"
	"testing"

	"charm.land/cvt"
)

type testPTY struct{ bytes.Buffer }

func (*testPTY) Close() error          { return nil }
func (*testPTY) Resize(int, int) error { return nil }

func replay(t *testing.T, data []byte) *cvt.Emulator {
	t.Helper()
	client := cvt.NewEmulator(cols, rows)
	t.Cleanup(func() { client.Close() })
	go io.Copy(io.Discard, client)
	if _, err := client.Write(data); err != nil {
		t.Fatal(err)
	}
	return client
}

func TestTerminal(t *testing.T) {
	term := newTerminal(&testPTY{})
	defer term.close()
	term.feed([]byte("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[4;7H\x1b[31m你好\x1b[0m!"))
	_, slow, detach := term.Attach()
	defer detach()
	term.feed([]byte("\x1b[?2026hmore\x1b[6;"))
	repaint, out, cancel := term.Attach()
	defer cancel()
	client := replay(t, repaint)
	if !client.CursorHidden() || !client.IsAltScreen() || client.Render() != term.screen.Render() || client.CursorPosition() != term.screen.CursorPosition() {
		t.Fatal("style, cursor or text changed on attach")
	}
	rest := []byte("10Hafter reattach\x1b[?2026l")
	term.feed(rest)
	p := <-out
	if !bytes.Equal(p, rest) {
		t.Fatalf("unexpected live data %q", p)
	}
	client.Write(p)
	if client.String() != term.Text() || !strings.Contains(term.Text(), "after reattach") {
		t.Fatal("gap in repaint")
	}
	cancel()
	if _, open := <-out; open {
		t.Fatal("cancel did not close output")
	}
	for range cap(slow) {
		term.feed([]byte("."))
	}
	for range cap(slow) {
		<-slow
	}
	select {
	case _, open := <-slow:
		if open {
			t.Fatal("extra output")
		}
	default:
		t.Fatal("slow subscriber still open")
	}
	if err := term.Resize(80, 20); err != nil {
		t.Fatal(err)
	}
	if term.screen.Width() != 80 || term.screen.Height() != 20 {
		t.Fatal("resize failed")
	}
}

func TestTrustScreen(t *testing.T) {
	dialog := "Trust this folder?\nC:\\test\n > No, exit\n   Yes, I trust this folder\n enter to confirm · esc to cancel"
	if seen, yes := trustScreen(dialog); !seen || yes {
		t.Error("wrong default")
	}
	selected := strings.NewReplacer("> No", "  No", "  Yes", "❯ Yes").Replace(dialog)
	if seen, yes := trustScreen(selected); !seen || !yes {
		t.Error("didn't see Yes")
	}
	for _, text := range []string{"Trust this folder?", strings.Replace(dialog, ">", " ", 1), " > 1. Yes\nenter to confirm", "I trust this folder", strings.Replace(dialog, "enter to confirm", "", 1)} {
		if seen, _ := trustScreen(text); seen {
			t.Errorf("false positive: %q", text)
		}
	}
}

func TestBypassScreen(t *testing.T) {
	dialog := "WARNING: Claude Code running in Bypass Permissions mode\n > No, exit\n   Yes, I accept\n enter to confirm · esc to cancel"
	if seen, yes := bypassScreen(dialog); !seen || yes {
		t.Error("wrong default")
	}
	selected := strings.NewReplacer("> No", "  No", "  Yes", "❯ Yes").Replace(dialog)
	if seen, yes := bypassScreen(selected); !seen || !yes {
		t.Error("didn't see Yes")
	}
	for _, part := range []string{"Bypass Permissions mode", "No, exit", "Yes, I accept", ">", "enter to confirm"} {
		if seen, _ := bypassScreen(strings.Replace(dialog, part, "", 1)); seen {
			t.Errorf("matched without %q", part)
		}
	}
	if seen, _ := trustScreen(dialog); seen {
		t.Error("folder approval could answer bypass consent")
	}
}

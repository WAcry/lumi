package terminal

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
	client := cvt.NewEmulator(Cols, Rows)
	t.Cleanup(func() { client.Close() })
	go io.Copy(io.Discard, client)
	if _, err := client.Write(data); err != nil {
		t.Fatal(err)
	}
	return client
}

func TestTerminal(t *testing.T) {
	term := New(&testPTY{})
	defer term.Close()
	term.Feed([]byte("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[4;7H\x1b[31m你好\x1b[0m!"))
	_, slow, detach, _ := term.Attach()
	defer detach()
	term.Feed([]byte("\x1b[?2026hmore\x1b[6;"))
	repaint, out, cancel, _ := term.Attach()
	defer cancel()
	client := replay(t, repaint)
	if !client.CursorHidden() || !client.IsAltScreen() || client.Render() != term.screen.Render() || client.CursorPosition() != term.screen.CursorPosition() {
		t.Fatal("style, cursor or text changed on attach")
	}
	rest := []byte("10Hafter reattach\x1b[?2026l")
	term.Feed(rest)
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
		term.Feed([]byte("."))
	}
	for n := range cap(slow) {
		data, ok := <-slow
		if !ok || (data == nil) != (n == cap(slow)-1) {
			t.Fatal("expected live bytes followed by a single repaint marker", n)
		}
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

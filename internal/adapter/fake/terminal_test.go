package fake

import (
	"bytes"
	"strings"
	"testing"

	"github.com/WAcry/lumi/internal/core"
)

func TestTerminal(t *testing.T) {
	a := &Adapter{}
	plain, _ := a.Open(t.Context(), core.SessionSpec{})
	if plain.Terminal() != nil {
		t.Fatal("terminal enabled by default")
	}
	s, _ := a.Open(t.Context(), core.SessionSpec{Instance: core.Instance{FakeTerminal: true}})
	term := s.Terminal()
	first, out, cancel, _ := term.Attach()
	defer cancel()
	if !bytes.Contains(first, []byte("\x1b[?1049h")) || !strings.Contains(term.Text(), "セッション") {
		t.Fatal("no ANSI screen")
	}
	if _, err := term.Write([]byte("hello\r")); err != nil || string(<-out) != "hello\r\n" {
		t.Fatal("echo", err)
	}
	if err := term.Resize(90, 25); err != nil || !bytes.Contains(<-out, []byte("[resize 90x25]")) {
		t.Fatal("resize", err)
	}
	screen, _, detach, _ := term.Attach()
	detach()
	if !bytes.Contains(screen, []byte("hello\r\n\r\n  [resize 90x25]")) {
		t.Fatal("repaint")
	}
	term.Write(bytes.Repeat([]byte("a"), historyLimit*3))
	screen, _, detach, _ = term.Attach()
	detach()
	if len(screen) > len(first)+historyLimit {
		t.Fatal("unbounded history")
	}
	<-out
	s.Close(t.Context())
	if _, ok := <-out; ok {
		t.Fatal("still subscribed")
	}
}

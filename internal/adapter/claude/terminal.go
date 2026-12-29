package claude

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"charm.land/cvt"
	"github.com/charmbracelet/x/ansi"
	"github.com/charmbracelet/x/ansi/parser"
)

const (
	cols = 120
	rows = 40
)

type ptyDevice interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}

type terminal struct {
	device  ptyDevice
	writeMu sync.Mutex
	closed  bool
	mu      sync.Mutex // a snapshot and the first live byte share this lock
	screen  *cvt.Emulator
	subs    map[chan []byte]bool
	paste   bool
	parser  *ansi.Parser
	partial []byte
}

func newTerminal(p ptyDevice) *terminal {
	t := &terminal{device: p, screen: cvt.NewEmulator(cols, rows), subs: make(map[chan []byte]bool), parser: ansi.NewParser()}
	t.screen.SetScrollbackSize(rows)
	// Attach needs the live cells even if a synchronized frame straddles
	// two PTY reads. Subscribers still receive the synchronization codes.
	t.screen.RegisterCsiHandler(ansi.Command('?', 0, 'h'), func(p ansi.Params) bool {
		return len(p) == 1 && p[0] == 2026
	})
	t.screen.SetCallbacks(cvt.Callbacks{
		EnableMode: func(m ansi.Mode) {
			if m == ansi.ModeBracketedPaste {
				t.paste = true
			}
		},
		DisableMode: func(m ansi.Mode) {
			if m == ansi.ModeBracketedPaste {
				t.paste = false
			}
		},
	})
	// The emulator writes terminal query replies to a synchronous pipe.
	// Only the attached native terminal should send replies to the PTY.
	go io.Copy(io.Discard, t.screen)
	return t
}

func (t *terminal) read() {
	t.mu.Lock()
	device := t.device
	t.mu.Unlock()
	buf := make([]byte, 8192)
	for {
		n, err := device.Read(buf)
		if n > 0 {
			t.feed(bytes.Clone(buf[:n]))
		}
		if err != nil {
			return
		}
	}
}

// Keep the terminal and attached viewers across a permission-mode resume.
func (t *terminal) replace(device ptyDevice) {
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	t.mu.Lock()
	old := t.device
	t.device = device
	t.mu.Unlock()
	old.Close()
	t.feed([]byte("\x1bc"))
	go t.read()
}

func (t *terminal) feed(p []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.subs == nil {
		return
	}
	t.screen.Write(p)
	// A read can end in the middle of a UTF-8 character or control sequence.
	// It hasn't painted anything yet, but a new client needs its prefix.
	for _, b := range p {
		t.parser.Advance(b)
		if t.parser.State() == parser.GroundState {
			t.partial = t.partial[:0]
		} else if len(t.partial) < 65536 {
			t.partial = append(t.partial, b)
		}
	}
	for ch := range t.subs {
		select {
		case ch <- p:
		default:
			delete(t.subs, ch)
			close(ch)
		}
	}
}

func (t *terminal) Attach() ([]byte, <-chan []byte, func()) {
	t.mu.Lock()
	defer t.mu.Unlock()
	ch := make(chan []byte, 32)
	if t.subs == nil {
		close(ch)
	} else {
		t.subs[ch] = true
	}
	cancel := func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.subs[ch] {
			delete(t.subs, ch)
			close(ch)
		}
	}
	var b bytes.Buffer
	if t.screen.IsAltScreen() {
		b.WriteString("\x1b[?1049h")
	}
	b.WriteString("\x1b[0m\x1b[2J\x1b[H")
	b.WriteString(strings.ReplaceAll(t.screen.Render(), "\n", "\r\n"))
	pos := t.screen.CursorPosition()
	fmt.Fprintf(&b, "\x1b[0m\x1b[%d;%dH", pos.Y+1, pos.X+1)
	if t.screen.CursorHidden() {
		b.WriteString("\x1b[?25l")
	} else {
		b.WriteString("\x1b[?25h")
	}
	if t.paste {
		b.WriteString(ansi.SetModeBracketedPaste)
	}
	b.Write(t.partial)
	return b.Bytes(), ch, cancel
}

func (t *terminal) Write(p []byte) (int, error) {
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	return t.write(p)
}

// Caller holds writeMu across a sequence of keystrokes.
func (t *terminal) write(p []byte) (int, error) {
	if t.closed {
		return 0, io.ErrClosedPipe
	}
	return t.device.Write(p)
}

func (t *terminal) Resize(w, h int) error {
	if w < 1 || h < 1 || w > 4096 || h > 4096 || w*h > 1024*1024 {
		return errors.New("invalid terminal size")
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.subs == nil {
		return io.ErrClosedPipe
	}
	if err := t.device.Resize(w, h); err != nil {
		return err
	}
	t.screen.Resize(w, h)
	return nil
}

func (t *terminal) Text() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.screen.String()
}

func (t *terminal) close() {
	t.mu.Lock()
	for ch := range t.subs {
		close(ch)
	}
	t.subs = nil
	t.screen.Close()
	t.mu.Unlock()
	t.writeMu.Lock()
	t.closed = true
	t.writeMu.Unlock()
	t.device.Close()
}

package terminal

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
	Cols = 120
	Rows = 40
)

type Device interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}

type Terminal struct {
	device  Device
	WriteMu sync.Mutex
	closed  bool
	mu      sync.Mutex // a snapshot and the first live byte share this lock
	screen  *cvt.Emulator
	subs    map[chan []byte]bool
	paste   bool
	parser  *ansi.Parser
	partial []byte
}

func New(p Device) *Terminal {
	t := &Terminal{device: p, screen: cvt.NewEmulator(Cols, Rows), subs: make(map[chan []byte]bool), parser: ansi.NewParser()}
	t.screen.SetScrollbackSize(Rows)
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

func (t *Terminal) ReadLoop() {
	t.mu.Lock()
	device := t.device
	t.mu.Unlock()
	buf := make([]byte, 8192)
	for {
		n, err := device.Read(buf)
		if n > 0 {
			t.Feed(bytes.Clone(buf[:n]))
		}
		if err != nil {
			return
		}
	}
}

// Keep the terminal and attached viewers across a permission-mode resume.
func (t *Terminal) Replace(device Device) {
	t.WriteMu.Lock()
	defer t.WriteMu.Unlock()
	t.mu.Lock()
	old := t.device
	t.device = device
	t.mu.Unlock()
	old.Close()
	t.Feed([]byte("\x1bc"))
	go t.ReadLoop()
}

func (t *Terminal) Feed(p []byte) {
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
		// Reserve the last slot for a repaint marker. Dropping the oldest
		// chunk could splice two unrelated escape sequences together.
		if len(ch) < cap(ch)-1 {
			ch <- p
			continue
		}
		ch <- nil
		delete(t.subs, ch)
		close(ch)
	}
}

func (t *Terminal) Attach() ([]byte, <-chan []byte, func(), error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	ch := make(chan []byte, 32+1)
	if t.subs == nil {
		return nil, nil, nil, io.ErrClosedPipe
	}
	t.subs[ch] = true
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
	return b.Bytes(), ch, cancel, nil
}

func (t *Terminal) Write(p []byte) (int, error) {
	t.WriteMu.Lock()
	defer t.WriteMu.Unlock()
	return t.WriteLocked(p)
}

// Caller holds WriteMu across a sequence of keystrokes.
func (t *Terminal) WriteLocked(p []byte) (int, error) {
	if t.closed {
		return 0, io.ErrClosedPipe
	}
	return t.device.Write(p)
}

func (t *Terminal) Resize(w, h int) error {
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

func (t *Terminal) Text() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.screen.String()
}

func (t *Terminal) Close() {
	t.mu.Lock()
	for ch := range t.subs {
		close(ch)
	}
	t.subs = nil
	t.screen.Close()
	t.mu.Unlock()
	t.WriteMu.Lock()
	t.closed = true
	t.WriteMu.Unlock()
	t.device.Close()
}

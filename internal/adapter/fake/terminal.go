package fake

import (
	"bytes"
	"fmt"
	"io"
	"sync"

	"github.com/charmbracelet/x/ansi"
)

// An echo-only screen for UI fixtures. Input is never sent to a shell.
const banner = "\x1b[?1049h\x1b[2J\x1b[H\x1b[1mAlternate screen\x1b[0m\x1b[?1049l" +
	"\x1b[2J\x1b[H\x1b[38;5;173m╭──────────────────────────────────╮\r\n" +
	"│\x1b[4G\x1b[1mLumi   /   Terminal\x1b[22m\x1b[36G│\r\n" +
	"╰──────────────────────────────────╯\x1b[0m\r\n\r\n" +
	"\x1b[1m  会话已就绪   セッション開始\x1b[0m\r\n" +
	"  \x1b[38;5;67m██\x1b[38;5;73m██\x1b[38;5;108m██\x1b[38;5;179m██\x1b[38;2;214;120;78m██  真彩色\x1b[0m\r\n\r\n" +
	"  仅回显输入，不执行命令。\r\n"

const historyLimit = 64 << 10

type terminal struct {
	mu         sync.Mutex
	cols, rows int
	history    []byte
	subs       map[chan []byte]bool
}

func newTerminal() *terminal {
	return &terminal{subs: make(map[chan []byte]bool)}
}

func (t *terminal) Attach() ([]byte, <-chan []byte, func(), error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	ch := make(chan []byte, 32+1)
	if t.subs == nil {
		return nil, nil, nil, io.ErrClosedPipe
	}
	t.subs[ch] = true
	return append([]byte(banner), t.history...), ch, func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.subs[ch] {
			delete(t.subs, ch)
			close(ch)
		}
	}, nil
}

func (t *terminal) emit(p []byte) error {
	if t.subs == nil {
		return io.ErrClosedPipe
	}
	t.history = append(t.history, p...)
	if len(t.history) > historyLimit {
		t.history = bytes.Clone(t.history[len(t.history)-historyLimit:])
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
	return nil
}

func (t *terminal) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if err := t.emit(bytes.ReplaceAll(p, []byte("\r"), []byte("\r\n"))); err != nil {
		return 0, err
	}
	if bytes.HasSuffix(t.history, []byte("/exit\r\n")) {
		for ch := range t.subs {
			close(ch)
			delete(t.subs, ch)
		}
		t.history = nil
	}
	return len(p), nil
}

func (t *terminal) Resize(cols, rows int) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cols, t.rows = cols, rows
	return t.emit(fmt.Appendf(nil, "\r\n  [resize %dx%d]\r\n  ❯ ", cols, rows))
}

func (t *terminal) Text() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return ansi.Strip(banner + string(t.history))
}

func (t *terminal) close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for ch := range t.subs {
		close(ch)
	}
	t.subs = nil
}

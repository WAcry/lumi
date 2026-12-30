package proto

import (
	"errors"
	"sync"

	"github.com/WAcry/lumi/internal/core"
)

const terminalLimit = 256 << 10

type terminal struct {
	term    core.Terminal
	out     <-chan []byte
	cancel  func()
	release func()
	id      uint32
	input   chan []byte
	done    chan struct{}
	mu      sync.Mutex
	buf     []byte
	queued  bool
	ready   chan struct{}
}

func (p *peer) attach(id core.ThreadID, ch uint32) error {
	term, release, err := p.server.Bus.Terminal(id)
	if err != nil {
		return err
	}
	t := &terminal{term: term, release: release, id: ch, input: make(chan []byte, 16), done: make(chan struct{}), ready: make(chan struct{}, 1)}
	if err := t.subscribe(); err != nil {
		release()
		return err
	}
	p.termsMu.Lock()
	p.terms[ch] = t
	p.termsMu.Unlock()
	return nil
}

func (p *peer) terminal(id uint32) *terminal {
	p.termsMu.Lock()
	defer p.termsMu.Unlock()
	return p.terms[id]
}

func (p *peer) closeTerminal(id uint32, err error) bool {
	p.termsMu.Lock()
	t := p.terms[id]
	if t != nil {
		delete(p.terms, id)
		t.close()
	}
	p.termsMu.Unlock()
	if t != nil && err != nil {
		p.send(control(Packet{T: "error", Channel: id, Error: &Error{"terminal", err.Error(), "adapter"}}))
	}
	return t != nil
}

func (t *terminal) writeInput(p *peer) {
	for {
		select {
		case <-t.done:
			return
		case data := <-t.input:
			select {
			case <-t.done:
				return
			default:
			}
			if _, err := t.term.Write(data); err != nil {
				p.closeTerminal(t.id, err)
				return
			}
		}
	}
}
func (t *terminal) close() {
	close(t.done)
	if t.release != nil {
		t.release()
	}
}
func (t *terminal) pop() Frame {
	t.mu.Lock()
	defer t.mu.Unlock()
	select {
	case <-t.done:
		return Frame{}
	default:
	}
	n := min(len(t.buf), 32<<10)
	f := Frame{t.id, t.buf[:n:n]}
	t.buf = t.buf[n:]
	if len(t.buf) == 0 {
		t.buf = nil
	}
	t.queued = false
	select {
	case t.ready <- struct{}{}:
	default:
	}
	return f
}

// Subscribe before releasing the old viewer. A repaint must not tear down
// an on-demand TUI, even when there is only one client.
func (t *terminal) subscribe() error {
	repaint, out, cancel, err := t.term.Attach()
	if err != nil {
		return err
	}
	if t.cancel != nil {
		t.cancel()
	}
	t.out, t.cancel = out, cancel
	t.mu.Lock()
	t.buf = repaint
	t.mu.Unlock()
	return nil
}

func (t *terminal) pump(p *peer) {
	defer func() { t.cancel() }()
	for {
		t.mu.Lock()
		send := !t.queued && len(t.buf) > 0
		if send {
			t.queued = true
		}
		t.mu.Unlock()
		if send {
			select {
			case p.low <- t:
			case <-t.done:
				return
			case <-p.done:
				return
			}
		}
		select {
		case <-t.done:
			return
		case <-p.done:
			return
		case <-t.ready:
		case data, ok := <-t.out:
			if !ok {
				p.closeTerminal(t.id, errors.New("terminal exited"))
				return
			}
			t.mu.Lock()
			retry := data == nil || len(t.buf)+len(data) > terminalLimit
			if !retry {
				t.buf = append(t.buf, data...)
			}
			t.mu.Unlock()
			if retry {
				if err := t.subscribe(); err != nil {
					p.closeTerminal(t.id, err)
					return
				}
			}
		}
	}
}

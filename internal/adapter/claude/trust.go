package claude

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// Only consider a complete startup dialog, never a mention of it in output.
func trustScreen(text string) (visible, yes bool) {
	text = strings.ToLower(text)
	if !strings.Contains(text, "trust this folder?") || !strings.Contains(text, "enter to confirm") ||
		!strings.Contains(text, "no, exit") || !strings.Contains(text, "yes, i trust this folder") {
		return false, false
	}
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, ">") || strings.HasPrefix(line, "❯") || strings.HasPrefix(line, "›") {
			choice := strings.TrimSpace(strings.TrimLeft(line, ">❯›"))
			switch choice {
			case "yes, i trust this folder":
				return true, true
			case "no, exit":
				return true, false
			}
		}
	}
	return false, false
}

func (s *session) clearTrust() {
	for id, q := range s.requests {
		if q.kind == core.RequestTrust {
			s.resolve(id)
		}
	}
}

func (s *session) watchStartup() {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	start := time.Now()
	blocked := false
	for {
		select {
		case <-s.done:
			return
		case <-ticker.C:
		}
		visible, _ := trustScreen(s.term.Text())
		s.mu.Lock()
		if s.ready || s.exited {
			s.mu.Unlock()
			return
		}
		if visible && len(s.requests) == 0 {
			s.ask(core.Request{ID: rand.Text(), Kind: core.RequestTrust, Title: "Trust this folder?", Detail: s.cwd})
		} else if !visible && !blocked && time.Since(start) > 10*time.Second {
			blocked = true
			s.emit(core.Event{Kind: core.EvState, State: core.StateBlocked})
		}
		s.mu.Unlock()
	}
}

func (s *session) answerTrust(ctx context.Context, allow bool) error {
	if !allow {
		if visible, _ := trustScreen(s.term.Text()); !visible {
			return errors.New("trust prompt not visible")
		}
		// "No, exit" ends the process. A lone Esc is sometimes lost
		// while the terminal is still starting.
		return s.Close(ctx)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s.term.writeMu.Lock()
	defer s.term.writeMu.Unlock()
	entered := false
	for {
		visible, yes := trustScreen(s.term.Text())
		if !visible {
			if entered {
				return nil
			}
			return errors.New("trust prompt not visible")
		}
		key := "\x1b[B"
		if yes {
			key = "\r"
			entered = true
		}
		if _, err := s.term.write([]byte(key)); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.done:
			return errClosed
		case <-time.After(250 * time.Millisecond):
		}
	}
}

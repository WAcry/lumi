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
	return startupChoice(text, "trust this folder?", "yes, i trust this folder")
}

func bypassScreen(text string) (visible, yes bool) {
	return startupChoice(text, "warning: claude code running in bypass permissions mode", "yes, i accept")
}

func startupChoice(text, heading, accept string) (visible, yes bool) {
	text = strings.ToLower(text)
	if !strings.Contains(text, heading) || !strings.Contains(text, "enter to confirm") {
		return false, false
	}
	var hasNo, hasYes, noSelected bool
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		choice := strings.TrimSpace(strings.TrimLeft(line, ">❯›"))
		switch choice {
		case accept:
			hasYes = true
			yes = line != choice
		case "no, exit":
			hasNo = true
			noSelected = line != choice
		}
	}
	if !hasNo || !hasYes || noSelected == yes {
		return false, false
	}
	return true, yes
}

func (s *session) clearTrust() {
	for id, q := range s.requests {
		if q.kind == core.RequestTrust {
			s.resolve(id)
		}
	}
}

func (s *session) watchStartup(done <-chan struct{}) {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	start := time.Now()
	blocked := false
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
		}
		s.mu.Lock()
		if s.ready || s.closing || s.exited || s.processDone != done {
			s.mu.Unlock()
			return
		}
		text := s.term.Text()
		folder, _ := trustScreen(text)
		bypass, _ := bypassScreen(text)
		if folder || bypass {
			// Folder trust and bypass consent can appear back to back, before ready.
			for id, q := range s.requests {
				if q.kind == core.RequestTrust && q.bypass != bypass {
					s.resolve(id)
				}
			}
			if len(s.requests) == 0 {
				r := core.Request{ID: rand.Text(), Kind: core.RequestTrust, Title: "Trust this folder?", Detail: s.cwd}
				if bypass {
					r.Title = "Allow Claude Code to run without asking for permission?"
					r.Detail = "Claude Code can edit files and run potentially dangerous commands without approval in " + s.cwd
				}
				s.ask(r).bypass = bypass
			}
		} else if !blocked && time.Since(start) > 10*time.Second {
			blocked = true
			s.emit(core.Event{Kind: core.EvState, State: core.StateBlocked})
		}
		s.mu.Unlock()
	}
}

func (s *session) answerTrust(ctx context.Context, q *request, r core.Resolution, done <-chan struct{}) error {
	screen := trustScreen
	if q.bypass {
		screen = bypassScreen
	} else if !r.Allow {
		if visible, _ := trustScreen(s.term.Text()); !visible {
			return errors.New("trust prompt not visible")
		}
		// "No, exit" ends the process. A lone Esc is sometimes lost
		// while the terminal is still starting.
		q.resolution.Store(&r)
		return s.Close(ctx)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s.term.WriteMu.Lock()
	defer s.term.WriteMu.Unlock()
	select {
	case <-done:
		return errClosed
	default:
	}
	entered := false
	for {
		visible, yes := screen(s.term.Text())
		if !visible {
			if entered {
				return nil
			}
			return errors.New("trust prompt not visible")
		}
		key := "\x1b[B"
		if yes == r.Allow {
			key = "\r"
		} else if !r.Allow {
			key = "\x1b[A"
		}
		if _, err := s.term.WriteLocked([]byte(key)); err != nil {
			return err
		}
		if key == "\r" {
			q.resolution.Store(&r)
			entered = true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-done:
			if entered && !r.Allow {
				return nil // "No, exit" closed this PTY.
			}
			return errClosed
		case <-time.After(250 * time.Millisecond):
		}
	}
}

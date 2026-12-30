package claude

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"time"

	"github.com/WAcry/lumi/internal/core"
)

// 2.1.358 spells the engine's "default" as "manual" on the CLI.
var modes = map[core.Permission]string{
	core.PermissionAsk: "manual", core.PermissionEdits: "acceptEdits",
	core.PermissionAuto: "auto", core.PermissionFull: "bypassPermissions",
}

func permission(mode string) core.Permission {
	if mode == "default" {
		return core.PermissionAsk
	}
	for p, m := range modes {
		if mode == m {
			return p
		}
	}
	return ""
}

// Caller holds mu. A missing native effort must clear the last override.
func (s *session) updateSettings(e modEvent) {
	s.effective.Model = cmp.Or(e.Model, s.effective.Model)
	s.effective.Effort = cmp.Or(s.chosen.Effort, e.Effort)
	if e.Mode != "" {
		s.effective.Permission = permission(e.Mode)
	}
}

// Caller holds the terminal writer across this check and the keystrokes.
func (s *session) checkComposer(ctx context.Context, command string) (modEvent, error) {
	status, err := s.send(ctx, &call{Query: "check", Command: command})
	if err != nil {
		return status, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state == core.StateBusy || s.state == core.StateBlocked || s.turn != "" || s.nextOrigin != "" || !s.ready || len(s.requests) > 0 {
		return status, core.ErrBusy
	}
	if status.Draft {
		return status, fmt.Errorf("%w: Claude Code terminal contains an unsent draft", core.ErrRejected)
	}
	return status, nil
}

func (s *session) configure(ctx context.Context, next core.Settings) error {
	s.mu.Lock()
	chosen, defaultMode := s.chosen, s.defaults.Permission
	s.mu.Unlock()
	if next == chosen {
		return nil
	}
	if next.Permission != chosen.Permission {
		if _, ok := modes[next.Permission]; next.Permission != "" && !ok {
			return fmt.Errorf("%w: unknown Claude Code permission %q", core.ErrRejected, next.Permission)
		}
		if err := s.switchMode(ctx, cmp.Or(next.Permission, defaultMode)); err != nil {
			return err
		}
	}
	// Replace both step overrides together, including an empty set.
	if next.Model != chosen.Model || next.Effort != chosen.Effort {
		overrides := core.Settings{Model: next.Model, Effort: next.Effort}
		if _, err := s.send(ctx, &call{Query: "configure", Settings: &overrides}); err != nil {
			return err
		}
	}
	s.mu.Lock()
	s.chosen = next
	s.mu.Unlock()
	return nil
}

func (s *session) switchMode(ctx context.Context, target core.Permission) error {
	s.term.WriteMu.Lock()
	status, err := s.checkComposer(ctx, "")
	if err == nil && target != "" && permission(status.Mode) != target && target != core.PermissionFull {
		// Engine state is read-only. Cycle one step at a time and verify
		// every transition, including intermediate modes such as plan.
		seen := map[string]bool{}
		for permission(status.Mode) != target && !seen[status.Mode] {
			before := status.Mode
			seen[before] = true
			if _, err = s.term.WriteLocked([]byte("\x1b[Z")); err != nil {
				break
			}
			for range 10 {
				select {
				case <-ctx.Done():
					s.term.WriteMu.Unlock()
					return ctx.Err()
				case <-time.After(75 * time.Millisecond):
				}
				status, err = s.checkComposer(ctx, "")
				if err != nil || status.Mode != before {
					break
				}
			}
			if err != nil {
				break
			}
		}
	}
	s.term.WriteMu.Unlock()
	if err != nil {
		return err
	}
	// An explicit startup flag hid the native default. Resume without it.
	if target == "" || target == core.PermissionFull && permission(status.Mode) != target {
		return s.restartMode(ctx, permission(status.Mode), target)
	}
	if permission(status.Mode) != target {
		return fmt.Errorf("Claude Code could not switch to %s (mode %s)", target, status.Mode)
	}
	s.mu.Lock()
	s.effective.Permission = target
	s.mu.Unlock()
	return nil
}

// Caller holds mu. Before the first turn there's no transcript to resume.
func (s *session) resumeCommand(p core.Permission) (*exec.Cmd, error) {
	spec := s.spec
	spec.Settings = s.chosen
	spec.Settings.Permission = p
	if s.hasHistory {
		spec.NativeID = s.id
	}
	return command(spec, s.id, s.mod, s.url)
}

// The default Shift+Tab cycle cannot enter bypassPermissions. Opting in
// up front prompts for consent even in manual mode.
func (s *session) restartMode(ctx context.Context, previous, target core.Permission) error {
	s.mu.Lock()
	if s.closing || s.exited {
		s.mu.Unlock()
		return errClosed
	}
	if s.busy() {
		s.mu.Unlock()
		return core.ErrBusy
	}
	cmd, err := s.resumeCommand(target)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	ready := make(chan struct{})
	s.effective.Permission = cmp.Or(previous, s.effective.Permission)
	s.fullDeclined = false
	s.restarted, s.restartCmd = ready, cmd
	if target == core.PermissionFull {
		s.emit(core.Event{Kind: core.EvNotice, Text: "Restarting Claude Code for full access."})
	}
	go s.shutdown(s.proc, s.processDone)
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.done:
		return errClosed
	case <-ready:
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.fullDeclined {
			return fmt.Errorf("%w: the user declined full access for Claude Code", core.ErrRejected)
		}
		if target == "" {
			s.defaults.Permission = s.effective.Permission
		} else if s.effective.Permission != core.PermissionFull {
			return errors.New("Claude Code did not enable full access")
		}
		return nil
	}
}

package bus

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

// Lookup never loads the thread. Adapter calls must run outside the bus lock.
func (b *Bus) Lookup(id ID) (Thread, core.Session, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	t, ok := b.state.Threads[id]
	if !ok {
		return Thread{}, nil, errors.New("unknown thread")
	}
	if l := b.live[id]; l != nil {
		return t, l.session, nil
	}
	return t, nil, nil
}

func (b *Bus) editThread(id ID, cmd string, edit func(*Thread) error) error {
	return b.update(func(c *change) error {
		t, ok := c.Threads[id]
		if !ok {
			return errors.New("unknown thread")
		}
		if err := edit(&t); err != nil {
			return err
		}
		c.Threads[id] = t
		c.cmd, c.result = cmd, true
		return nil
	})
}

func permission(p core.Permission) error {
	switch p {
	case "", core.PermissionAsk, core.PermissionEdits, core.PermissionAuto, core.PermissionFull:
		return nil
	}
	return fmt.Errorf("unknown permission %q (expected ask, edits, auto or full)", p)
}

// Omitted fields retain their choices. An explicit empty string resets one.
type SettingsPatch struct {
	Model      *string          `json:"model,omitempty"`
	Effort     *string          `json:"effort,omitempty"`
	Permission *core.Permission `json:"permission,omitempty"`
}

func (b *Bus) Configure(id ID, s SettingsPatch, cmd string) error {
	return b.editThread(id, cmd, func(t *Thread) error {
		if s.Model != nil {
			t.Model = *s.Model
		}
		if s.Effort != nil {
			t.Effort = *s.Effort
		}
		if s.Permission != nil {
			t.Permission = *s.Permission
		}
		return permission(t.Permission)
	})
}

func (b *Bus) Rename(id ID, name, cmd string) error {
	return b.editThread(id, cmd, func(t *Thread) error {
		if strings.TrimSpace(name) == "" {
			return errors.New("name required")
		}
		t.Name = shorten(name, 100)
		return nil
	})
}

func (b *Bus) Pin(id ID, pinned bool, order int, cmd string) error {
	return b.editThread(id, cmd, func(t *Thread) error {
		t.Pinned, t.Order = pinned, order
		return nil
	})
}

func (b *Bus) Archive(id ID, archived bool, cmd string) error {
	return b.update(func(c *change) error {
		if _, ok := c.Threads[id]; !ok {
			return errors.New("unknown thread")
		}
		for key, t := range c.Threads {
			if key == id || descendant(c.State, key, id) {
				t.Archived = archived
				c.Threads[key] = t
			}
		}
		if !archived {
			c.reveal(id)
		}
		c.cmd, c.result = cmd, true
		return nil
	})
}

// New input or a durable event must be visible even below archived parents.
func (c *change) reveal(id ID) {
	for id != "" {
		t := c.Threads[id]
		if t.Archived {
			t.Archived = false
			c.Threads[id] = t
		}
		id = t.Parent
	}
}

func (b *Bus) AutoArchive() error {
	return b.update(func(c *change) error {
		days := b.cfg.ArchiveAfterDays
		if days <= 0 {
			return nil
		}
		cutoff := c.now.AddDate(0, 0, -days)
		keep := map[ID]bool{}
		for _, t := range c.Threads {
			idle := t.State == ledger.Idle || t.Parent != "" && t.State == ledger.Stopped
			attention := t.Blocked || t.Paused || len(t.Requests) > 0 || t.Problem != ""
			if t.Pinned || !idle || attention || !t.Activity.Before(cutoff) {
				keep[t.Root] = true
			}
		}
		for _, m := range c.Pending {
			keep[c.Threads[m.To].Root] = true
		}
		for id, t := range c.Threads {
			if !keep[t.Root] {
				t.Archived = true
				c.Threads[id] = t
			}
		}
		return nil
	})
}

// Serialize expiration with validating and committing image references.
func (b *Bus) CleanBlobs(now time.Time) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	paths, err := b.db.ExpiredBlobs(now)
	if err != nil {
		return err
	}
	for _, path := range paths {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if _, err := b.db.Exec("DELETE FROM blobs WHERE path=?", path); err != nil {
			return err
		}
	}
	return nil
}

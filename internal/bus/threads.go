package bus

import (
	"errors"
	"fmt"
	"os"
	"regexp"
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

// A revision replaces the visible conversation. It must not strand an
// assignment on the previous version. An ordinary fork is always separate.
func canRevise(t Thread, work threadWork) bool {
	return !t.NativeAgent && t.ActiveAgents == 0 && len(t.Requests) == 0 && !work.pending &&
		t.State != ledger.Running && t.State != ledger.Starting && t.State != ledger.Queued &&
		(t.State != ledger.Stopped || t.Parent == "")
}

type Fork struct {
	Seq      int64
	Mode     string
	Expected *uint64 // editing archives the original thread
}

// Fork creates an independent session at a durable conversation boundary.
// A side chat is discoverable from its source. A revision archives the old
// version, preserving its messages, native session and unsent draft.
func (b *Bus) Fork(source ID, a Fork, cmd string) (ID, error) {
	seq, mode := a.Seq, a.Mode
	id := core.NewThreadID()
	err := b.update(func(c *change) error {
		src, ok := c.lookup(source)
		if !ok {
			return errors.New("unknown thread")
		}
		if src.NativeAgent {
			return errNativeAgent
		}
		revision := mode == "edit"
		if revision && a.Expected != nil && src.TriageVersion != *a.Expected {
			return errTriageChanged
		}
		if revision && (seq <= 0 || !canRevise(src, pendingWork(c.Pending, map[ID]bool{source: true})[source])) {
			return errors.New("choose a message after the thread has finished")
		}
		var f *ledger.Fork
		var intro *string
		var err error
		switch mode {
		case "edit":
			f, intro, err = b.db.EditAt(src, seq)
		case "", "branch", "side":
			f, err = b.db.ForkAt(source, seq)
			if mode == "side" {
				// A conversation can already have an active first turn.
				if seq == 0 && errors.Is(err, ledger.ErrNoForkPoint) {
					f, err = ledger.Beginning(src), nil
				}
			} else if mode == "" {
				mode = "branch"
			}
		default:
			return errors.New("unknown fork mode")
		}
		if err != nil {
			return err
		}
		f.Mode = mode
		if mode == "edit" {
			f.Edit = seq
		}
		t := Thread{ID: id, Root: id, Machine: src.Machine, Fork: f, PendingIntro: intro, Contacts: []ID{source},
			Instance: src.Instance, Harness: src.Harness, Settings: src.Settings, Cwd: src.Cwd,
			State: ledger.Idle, Created: c.now, Activity: c.now, TurnAt: c.now}
		if mode == "side" {
			t.SideOf = source
			if seq == 0 {
				t.PendingIntro = new(string)
			}
		} else if mode == "branch" && src.Name != "" {
			t.Name = shorten(src.Name, 97) + "的分叉"
		}
		if revision {
			t.SideOf = src.SideOf
			if t.SideOf != "" {
				t.Contacts = append(t.Contacts, t.SideOf)
			}
			if src.Parent != "" {
				t.Parent, t.Root, t.Depth = src.Parent, src.Root, src.Depth
			}
			t.Pinned, t.Order = src.Pinned, src.Order
			// Editing the first message also replaces its generated title.
			if !src.AutoName || f.Through != 0 {
				t.Name, t.AutoName = src.Name, src.AutoName
			}
			src.Pinned, src.Archived = false, true
			src.SnoozedUntil = ""
			c.put(src)
		}
		c.put(t)
		c.cmd, c.result = cmd, id
		return nil
	})
	return id, err
}

func (b *Bus) Promote(id ID, expected *uint64, cmd string) error {
	_, err := b.editTriage(id, expected, cmd, func(t *Thread) error {
		if t.SideOf == "" {
			return errors.New("choose a side chat")
		}
		t.SideOf = ""
		t.Archived = false
		return nil
	})
	return err
}

func (b *Bus) editThread(id ID, cmd string, edit func(*Thread) error) error {
	return b.update(func(c *change) error {
		c.cmd, c.result = cmd, true
		return b.edit(c, id, edit)
	})
}

func (b *Bus) edit(c *change, id ID, edit func(*Thread) error) error {
	t, ok := c.lookup(id)
	if !ok {
		return errors.New("unknown thread")
	}
	archived := t.Archived
	if err := edit(&t); err != nil {
		return err
	}
	c.put(t)
	if archived && !t.Archived && b.views[id] != 0 {
		b.warmView(c, t)
	}
	return nil
}

func permission(p core.Permission) error {
	switch p {
	case "", core.PermissionAsk, core.PermissionEdits, core.PermissionAuto, core.PermissionFull:
		return nil
	}
	return fmt.Errorf("unknown permission %q (expected ask, edits, auto or full)", p)
}

// An empty string resets a choice. Changing model also resets the
// model-specific effort unless the caller chose one in the same patch.
type SettingsPatch struct {
	Model      *string          `json:"model,omitempty"`
	Effort     *string          `json:"effort,omitempty"`
	Permission *core.Permission `json:"permission,omitempty"`
}

func (b *Bus) Configure(id ID, s SettingsPatch, cmd string) error {
	return b.editThread(id, cmd, func(t *Thread) error {
		if t.NativeAgent {
			return errNativeAgent
		}
		if s.Model != nil {
			inst := b.cfg.Instances[t.Instance]
			next := inst.NewSettings(core.Settings{Model: *s.Model})
			if inst.ModelDisabled(next.Model) {
				return fmt.Errorf("model %q is disabled for %s", next.Model, t.Instance)
			}
			if next.Model != t.Model || *s.Model == "" {
				t.Model, t.Effort = next.Model, next.Effort
			}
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
		t.Name, t.AutoName = shorten(name, 100), false
		return nil
	})
}

var (
	errTriageChanged = errors.New("thread triage changed")
	errNotIdle       = errors.New("thread not idle")
)

// Where the user has put a thread.
type Triage struct {
	Archived     bool   `json:"archived"`
	Pinned       bool   `json:"pinned"`
	Order        int    `json:"order"`
	SnoozedUntil string `json:"snoozedUntil"`
}

// TriageItem puts a thread in its place, provided it still has this version.
type TriageItem struct {
	Thread   ID      `json:"thread"`
	Expected *uint64 `json:"expected"`
	Triage
}

// The place a thread had before this change, ready for RestoreTriage.
func (c *change) undo(before Thread) *TriageItem {
	version := c.thread(before.ID).TriageVersion
	return &TriageItem{before.ID, &version, Triage{before.Archived, before.Pinned, before.Order, before.SnoozedUntil}}
}

// Triage edits return what takes them back. That is nil if the thread was
// already where it should go.
func (b *Bus) editTriage(id ID, expected *uint64, cmd string, edit func(*Thread) error) (undo *TriageItem, err error) {
	err = b.update(func(c *change) error {
		before, ok := c.lookup(id)
		if ok && expected != nil && *expected != before.TriageVersion {
			return errTriageChanged
		}
		if err := b.edit(c, id, edit); err != nil {
			return err
		}
		c.cmd, c.report = cmd, func() any {
			if undo = c.undo(before); *undo.Expected == before.TriageVersion {
				undo = nil
			}
			return undo
		}
		return nil
	})
	return undo, err
}

func (b *Bus) Pin(id ID, pinned bool, order int, expected *uint64, cmd string) (*TriageItem, error) {
	return b.editTriage(id, expected, cmd, func(t *Thread) error {
		t.Pinned, t.Order = pinned, order
		if pinned {
			t.Archived = false
			t.SnoozedUntil = ""
		}
		return nil
	})
}

// time.Parse also accepts single-digit hours, comma fractions and offsets
// such as +24:00. Keep the wire format readable by the desktop's Date parser.
var snoozeTime = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$`)

func (b *Bus) Snooze(id ID, until string, expected *uint64, cmd string) (*TriageItem, error) {
	return b.editTriage(id, expected, cmd, func(t *Thread) error {
		return setReminder(t, until, false)
	})
}

func setReminder(t *Thread, until string, restoring bool) error {
	if until == "" {
		t.SnoozedUntil = ""
		return nil
	}
	if t.Archived {
		return errors.New("cannot snooze an archived thread")
	}
	for _, q := range t.Requests {
		if q.Kind != core.RequestQuestion {
			return errors.New("cannot snooze a pending approval")
		}
	}
	if until != "forever" {
		at, err := time.Parse(time.RFC3339Nano, until)
		// Undo may bring back a reminder that came due while it was hidden.
		if err != nil || !snoozeTime.MatchString(until) || at.UTC().Year() > 9999 || !restoring && !at.After(time.Now()) {
			return errors.New("until must be a future RFC3339 timestamp, forever or an empty string")
		}
		until = at.UTC().Format(time.RFC3339Nano)
	}
	t.SnoozedUntil = until
	return nil
}

func (b *Bus) Archive(id ID, archived bool, expected *uint64, cmd string) (*TriageItem, error) {
	return b.editTriage(id, expected, cmd, func(t *Thread) error {
		t.Archived = archived
		if archived {
			t.SnoozedUntil = ""
		}
		return nil
	})
}

// RestoreTriage takes back edits. Every thread stands on its own, so one that
// has changed since doesn't keep the others from going back. It returns the
// new versions of those that did.
func (b *Bus) RestoreTriage(items []TriageItem, cmd string) (map[ID]uint64, error) {
	if len(items) == 0 || len(items) > maxBatch {
		return nil, errBatch
	}
	restored := make(map[ID]uint64)
	err := b.update(func(c *change) error {
		selected := make(map[ID]bool, len(items))
		for _, item := range items {
			selected[item.Thread] = true
		}
		work := pendingWork(c.Pending, selected)
		for _, item := range items {
			t, ok := c.lookup(item.Thread)
			if !ok || !selected[t.ID] || item.Expected == nil || *item.Expected != t.TriageVersion {
				continue
			}
			selected[t.ID] = false
			// Work that began in the meantime stays in sight.
			if item.Archived && !t.Archived && !canRevise(t, work[t.ID]) {
				continue
			}
			if b.edit(c, t.ID, func(t *Thread) error {
				t.Archived, t.Pinned, t.Order = item.Archived, item.Pinned, item.Order
				return setReminder(t, item.SnoozedUntil, true)
			}) == nil {
				restored[t.ID] = 0
			}
		}
		c.cmd, c.report = cmd, func() any {
			for id := range restored {
				restored[id] = c.thread(id).TriageVersion
			}
			return restored
		}
		return nil
	})
	return restored, err
}

type ArchiveItem struct {
	Thread   ID      `json:"thread"`
	Expected *uint64 `json:"expected"`
}

const maxBatch = 512

var errBatch = fmt.Errorf("select 1 to %d threads", maxBatch)

// ArchiveMany checks the selection under the same lock as the commit.
// A new delivery can make an unchanged triage version unsafe to hide.
func (b *Bus) ArchiveMany(items []ArchiveItem, cmd string) (undo []*TriageItem, err error) {
	if len(items) == 0 || len(items) > maxBatch {
		return nil, errBatch
	}
	selected := make(map[ID]bool, len(items))
	for _, item := range items {
		if item.Expected == nil || selected[item.Thread] {
			return nil, errTriageChanged
		}
		selected[item.Thread] = true
	}
	err = b.update(func(c *change) error {
		before := make([]Thread, len(items))
		work := pendingWork(c.Pending, selected)
		for i, item := range items {
			t, ok := c.lookup(item.Thread)
			if !ok || *item.Expected != t.TriageVersion || t.Archived {
				return errTriageChanged
			}
			if t.Parent != "" || t.SideOf != "" || t.NativeAgent {
				return errNotIdle
			}
			if t.State != ledger.Idle || t.Pinned || t.SnoozedUntil != "" ||
				t.Paused || t.Problem != "" || !canRevise(t, work[t.ID]) {
				return errNotIdle
			}
			before[i] = t
			t.Archived = true
			c.put(t)
		}
		c.cmd, c.report = cmd, func() any {
			for _, t := range before {
				undo = append(undo, c.undo(t))
			}
			return undo
		}
		return nil
	})
	return undo, err
}

// New input or a durable event must be visible even below archived parents.
func (c *change) reveal(id ID) {
	for id != "" {
		t := c.thread(id)
		if t.Archived {
			t.Archived = false
			c.put(t)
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
		// Drafts are saved outside the scheduler. Read them once, under
		// the same lock as draft.put. A deliberately archived draft
		// should not keep an otherwise idle parent in the sidebar.
		drafts, err := b.db.DraftThreads()
		if err != nil {
			return err
		}
		for _, id := range drafts {
			if t, ok := c.Threads[id]; ok && !t.Archived {
				keep[t.Root] = true
			}
		}
		for _, t := range c.Threads {
			idle := t.State == ledger.Idle || t.Parent != "" && t.State == ledger.Stopped
			attention := t.Paused || len(t.Requests) > 0 || t.Problem != "" || t.SnoozedUntil != ""
			recentlyRestored := !t.Archived && !t.ArchiveChangedAt.Before(cutoff)
			if b.views[t.ID] > 0 || t.Pinned || !idle || attention || recentlyRestored || !t.Activity.Before(cutoff) {
				keep[t.Root] = true
			}
		}
		for _, m := range c.Pending {
			keep[c.thread(m.To).Root] = true
		}
		for _, t := range c.Threads {
			if !t.Archived && !keep[t.Root] {
				t.Archived = true
				c.put(t)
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

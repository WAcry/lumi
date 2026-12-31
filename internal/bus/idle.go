package bus

import (
	"slices"
	"time"

	"github.com/WAcry/lumi/internal/core"
	"github.com/WAcry/lumi/internal/ledger"
)

const backgroundSilence = 4 * time.Hour

// SetViews replaces one connection's open panes. History subscriptions are
// independent: the desktop virtualizes off-screen panes and other clients
// may read a thread without opening it. Both sets are sorted and unique.
func (b *Bus) SetViews(previous, current []ID) {
	if slices.Equal(previous, current) {
		return
	}
	b.apply(func(c *change) {
		for _, id := range previous {
			if _, keep := slices.BinarySearch(current, id); keep {
				continue
			}
			if b.views[id] <= 1 {
				delete(b.views, id)
			} else {
				b.views[id]--
			}
		}
		for _, id := range current {
			if _, existed := slices.BinarySearch(previous, id); existed {
				continue
			}
			b.views[id]++
			if b.views[id] == 1 {
				b.warmView(c, c.thread(id))
			}
		}
	})
}

// Browsing the archive only needs the ledger. Warm an idle session when
// opening an active thread, or when restoring a thread already in view.
// Actual input always goes through delivery planning, even in the archive.
func (b *Bus) warmView(c *change, t Thread) {
	if !t.Archived && !t.NativeAgent && t.NativeID != "" && t.State == ledger.Idle &&
		b.live[t.ID] == nil && !b.hasDelivery(c, t) {
		c.after = append(c.after, func() { b.start(t, nil, true) })
	}
}

// Run after delivery planning, under the same lock and in the same commit.
// The scheduler's single timer wakes for the earliest delivery or unload.
func (b *Bus) planIdle(c *change, next time.Time) time.Time {
	for id, l := range b.live {
		t := c.thread(id)
		p := c.progress(l)
		if b.views[id] > 0 || !t.Loaded || t.State != ledger.Idle ||
			blocking(t) || !p.ready || p.active ||
			p.checking || p.submitting || p.recover != nil || b.hasDelivery(c, t) {
			if !p.idleSince.IsZero() {
				c.edit(l).idleSince = time.Time{}
			}
			continue
		}
		silentAt := p.lastEvent.Add(backgroundSilence)
		var due time.Time
		work, _ := l.session.(core.BackgroundWork)
		if (p.nativeBusy || work != nil && work.Busy()) && c.now.Before(silentAt) {
			if !p.idleSince.IsZero() {
				c.edit(l).idleSince = time.Time{}
			}
			due = silentAt
		} else {
			since := p.idleSince
			if since.IsZero() {
				since = c.now
				c.edit(l).idleSince = since
			}
			due = since.Add(b.cfg.IdleUnload)
			if !due.After(c.now) {
				b.scheduleUnload(c, &t)
				c.put(t)
				c.record(id, core.Event{Kind: core.EvUnloaded})
				continue
			}
		}
		if next.IsZero() || due.Before(next) {
			next = due
		}
	}
	return next
}

func (b *Bus) hasDelivery(c *change, t Thread) bool {
	if slices.ContainsFunc(c.Pending, func(m Message) bool {
		return m.To == t.ID && m.State == ledger.Delivering
	}) {
		return true
	}
	// A batch waiting for debounce is runnable. Held input and exhausted
	// budgets can wait on disk.
	batch, _ := c.batch(t)
	return len(batch) > 0 &&
		(c.Pending[batch[0]].From == User || c.thread(t.Root).Wakes < b.cfg.Budget)
}
